// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as renderBare,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAppDatasetCapability } from "@dohc/security-contract/dataset";
import { useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import type {
  CloudStatusResult,
  ListRelayShareLinksResult,
  SyncStatusResult,
} from "../ipc/bridgeContract";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "../ipc/ownerAppPublicationContract";
import { deferred } from "../testing/deferred";
import { OwnerAppReviewDialog, useReviewStatus } from "./OwnerAppPublication";
import { type AppPreviewResult } from "../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="ws-trip">{children}</WorkspaceSessionProvider>;
}

const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

const prepared: Extract<OwnerAppPublicationResult, { kind: "prepared" }> = {
  kind: "prepared",
  approvalId: "af28e679-fb6e-4b69-b852-c6f643e5d7ac",
  candidateDigest: "a".repeat(64),
  appRoot: "trip",
  versionId: "main",
  sourceRevision: "b".repeat(64),
  sourcePaths: ["trip/main.tsx", "trip/style.css"],
  likelySecrets: [],
  capabilities: [],
  externalNetwork: true,
};
const published: Extract<OwnerAppPublicationResult, { kind: "published" }> = {
  kind: "published",
  publicationId: "c".repeat(64),
  authorityRevision: 1,
};
const approvedCollection = {
  kind: "collection-create" as const,
  collectionPath: "trip/responses",
  schemaSha256: "a".repeat(64),
  allowedFields: ["destination"],
  requiredFields: ["destination"],
  readFields: ["destination"],
};
const datasetCapability = {
  kind: "dataset" as const,
  name: "Orders",
  datasetId: "00000000-0000-4000-8000-000000000001",
  revision: 1,
  revisionSha256: "a".repeat(64),
  operationIds: ["00000000-0000-4000-8000-000000000002"],
  operations: [
    {
      operationId: "00000000-0000-4000-8000-000000000002",
      name: "submit",
      access: "link" as const,
      readOnly: false,
    },
  ],
};
const datasetRow = {
  publicationId: published.publicationId,
  authorityRevision: 1,
  shareId: "share-trip",
  grantId: "grant-trip",
  active: true,
  linkCurrent: true,
  audience: "link" as const,
  datasetCapabilities: [datasetCapability],
  collectionCapability: null,
  manifestUnavailable: false as const,
  appRoot: "trip",
  sourceRevision: "b".repeat(64),
};
const row: ListRelayShareLinksResult["links"][number] = {
  shareId: "share-trip",
  grantId: "grant-trip",
  generation: 1,
  status: "active",
  createdAtMs: 1,
  revokedAtMs: null,
  lastUsedAtMs: null,
  url: null,
  urlIssuedAtMs: 1,
  dependents: [],
  selector: { paths: ["trip"], versionId: null },
  access: "view",
};
const page: ListRelayShareLinksResult = {
  supportedLinkAccess: ["view", "comment"],
  links: [row],
  independentGrants: [],
};
const syncedStatus: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  liveSessionsGeneration: 0,
  historyRecordingUnavailable: false,
  historyShareView: false,
};
type Checked = Extract<OwnerAppPublicationResult, { kind: "localChecked" }>;
type StagedSummary = NonNullable<Checked["staged"]>;
/** checkLocal's answer: the approval among rows, the rest ended, and the review the source or its error gives. */
function checkedAnswer(
  appRoot: string,
  rows: Checked["ended"],
  source: NonNullable<Checked["source"]> | string,
  more: Partial<
    Pick<Checked, "staged" | "history" | "collectionsChanged" | "collectionsUnchecked">
  > = {},
): Checked {
  const approval = rows.find((row) => row.approved) ?? null;
  const read = typeof source === "string" ? null : source;
  return {
    kind: "localChecked",
    appRoot,
    review: !approval
      ? "unapproved"
      : !read
        ? "unchecked"
        : read.sourceRevision === approval.sourceRevision
          ? "approved"
          : "changed",
    approval,
    ended: rows.filter((row) => !row.approved),
    ...(read ? { source: read } : { sourceError: source as string }),
    ...more,
  };
}
async function answer(request: OwnerAppPublicationRequest): Promise<OwnerAppPublicationResult> {
  if (request.action === "list") return { kind: "listed", publications: [], nextCursor: null };
  if (request.action === "checkLocal")
    return checkedAnswer(request.appRoot, [], {
      sourceRevision: prepared.sourceRevision,
      sourcePaths: [`${request.appRoot}/main.tsx`],
    });
  if (request.action === "prepareLocal") return { ...prepared, local: true };
  if (request.action === "prepare" || request.action === "reviewReactivation") return prepared;
  if (request.action === "approve") return published;
  if (request.action === "withdraw")
    return { kind: "withdrawn", publicationId: published.publicationId, authorityRevision: 2 };
  return { kind: "cancelled" };
}
const phoneSettings = (sendToPhones: boolean) => ({ settings: { apps: { sendToPhones } } });
const datasetAnswer = async (_request?: { action?: string }): Promise<unknown> => ({
  kind: "list",
  datasets: [
    {
      datasetId: datasetCapability.datasetId,
      datasetPath: "data/dataset.json",
      datasetAddressStatus: "available",
    },
  ],
  nextCursor: null,
});
const api = {
  dataset: vi.fn(datasetAnswer),
  listRelayShareLinks: vi.fn(async (): Promise<ListRelayShareLinksResult> => page),
  publishOwnerApp: vi.fn(answer),
  openExternalUrl: vi.fn(async () => undefined),
  cloudStatus: vi.fn(async (): Promise<CloudStatusResult> => ({
    connected: true,
    settled: true,
    workspaceSynced: true,
  })),
  getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => syncedStatus),
  getUserSettings: vi.fn(async () => phoneSettings(true)),
  retryPhoneApp: vi.fn(async () => undefined),
  onLocalAppsChanged: vi.fn((_listener: (event: { workspaceId: string }) => void) => () => {}),
  onWorkspaceActivity: vi.fn(
    (_listener: (event: { workspaceId?: string; paths?: string[] }) => void) => () => {},
  ),
  appPreview: vi.fn(async (_request: unknown): Promise<AppPreviewResult> => ({ kind: "opened" })),
  setAppWorkSummary: vi.fn(async (_request: unknown) => undefined),
};
const actions = (action: OwnerAppPublicationRequest["action"]) =>
  api.publishOwnerApp.mock.calls.map(([input]) => input).filter((input) => input.action === action);

// The App Widget owns whether the dialog is open, and closes it for another app.
function OwnerAppPublication(
  props: Omit<ComponentProps<typeof OwnerAppReviewDialog>, "visible" | "onClose" | "onReopen">,
) {
  const context = `${props.workspaceId}\0${props.appRoot}`;
  const [openFor, setOpenFor] = useState<string | null>(null);
  return (
    <>
      <button type="button" onClick={() => setOpenFor(context)}>
        Review app
      </button>
      {openFor === context ? (
        <OwnerAppReviewDialog
          {...props}
          visible
          onClose={() => setOpenFor(null)}
          onReopen={() => setOpenFor(context)}
        />
      ) : null}
    </>
  );
}

function ReviewStatusProbe(props: { workspaceId: string; appRoot: string }) {
  const status = useReviewStatus(props.workspaceId, props.appRoot, true);
  return <output data-testid="app-review-status">{status?.status ?? "review"}</output>;
}

// Opens the dialog and goes to its links through Manage publications.
async function open() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Review app" }));
  await user.click(await screen.findByRole("button", { name: "Manage publications" }));
  await waitFor(() => expect(screen.queryByText("Loading links…")).toBeNull());
}
async function review() {
  await open();
  await userEvent
    .setup()
    .selectOptions(screen.getByLabelText("Publication share link"), "grant-trip");
  await userEvent.setup().click(screen.getByRole("button", { name: "Prepare app" }));
  await screen.findByRole("heading", { name: "Publish for anyone with the link" });
}

describe("owner app publication", () => {
  beforeEach(() => {
    vi.stubGlobal("dohcDesktop", api);
  });
  afterEach(async () => {
    cleanup();
    // A build that was still being prepared cancels itself once the dialog is gone, which belongs to this test.
    await new Promise((resolve) => setTimeout(resolve));
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    api.listRelayShareLinks.mockResolvedValue(page);
    api.publishOwnerApp.mockImplementation(answer);
    api.cloudStatus.mockResolvedValue({ connected: true, settled: true, workspaceSynced: true });
    api.getSyncStatus.mockResolvedValue(syncedStatus);
    api.getUserSettings.mockResolvedValue(phoneSettings(true));
    api.onLocalAppsChanged.mockImplementation(() => () => {});
    api.onWorkspaceActivity.mockImplementation(() => () => {});
    api.dataset.mockImplementation(datasetAnswer);
  });

  it("reviews another version's app as that version's, without Main's publishing or work summary", async () => {
    const approved = {
      publicationId: published.publicationId,
      authorityRevision: 1,
      appRoot: "trip",
      sourceRevision: prepared.sourceRevision,
      approved: true,
      active: true,
      workSummary: { on: false },
    };
    let rows: Checked["ended"] = [];
    api.publishOwnerApp.mockImplementation(async (request) =>
      request.action === "checkLocal"
        ? checkedAnswer("trip", rows, {
            sourceRevision: prepared.sourceRevision,
            sourcePaths: ["trip/main.tsx"],
          })
        : answer(request),
    );
    const show = async (version?: { id: string; name?: string }) => {
      cleanup();
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" version={version} />);
      await userEvent.setup().click(screen.getByRole("button", { name: "Review app" }));
      await screen.findByRole("button", { name: /^\d files?$/ });
      return screen.getByTestId("app-publication-dialog").textContent;
    };
    const draft = { id: "draft", name: "Cheaper trip" };
    expect(await show()).toContain("appear here automatically");
    expect(await show(draft)).not.toContain("appear here automatically");
    expect(screen.getByText("Version: Cheaper trip")).toBeTruthy();

    rows = [{ ...approved, versionId: "main" }] as Checked["ended"];
    expect(await show()).toContain("Approved on this device");
    expect(await screen.findByRole("heading", { name: "Publish" })).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
    rows = [{ ...approved, versionId: "draft" }] as Checked["ended"];
    for (const read of [api.getUserSettings, api.listRelayShareLinks]) read.mockClear();
    const words = await show(draft);
    expect(words).toContain("Approved for this version");
    expect(words).not.toContain("Approved on this device");
    expect(api.listRelayShareLinks).not.toHaveBeenCalled();
    expect(api.getUserSettings).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Publish" })).toBeNull();
    expect(screen.queryByTestId("app-publish-rows")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    // Its changed source is approved on what it asks for. Main's comparison is with Main's approval.
    rows = [
      { ...approved, sourceRevision: "9".repeat(64), versionId: "draft" },
    ] as Checked["ended"];
    for (const change of [
      undefined,
      { adds: [], drops: [] },
      { adds: ["use the changed rules of Orders"], drops: [] },
    ]) {
      api.publishOwnerApp.mockImplementation(async (request) =>
        request.action === "checkLocal"
          ? checkedAnswer("trip", rows, {
              sourceRevision: prepared.sourceRevision,
              sourcePaths: ["trip/main.tsx"],
            })
          : request.action === "prepareLocal"
            ? {
                ...prepared,
                local: true,
                versionId: "draft",
                capabilities: [approvedCollection],
                workSummary: true,
                change,
              }
            : answer(request),
      );
      expect(await show(draft)).toContain("source changed since it was approved");
      const approve = screen.getByTestId<HTMLButtonElement>("app-publication-approve");
      await waitFor(() => expect(approve.disabled).toBe(false));
      const pending = screen.getByTestId("app-access-pending").textContent;
      expect(pending).toContain("Adds records");
      expect(pending).not.toMatch(/work summary|rules of Orders/i);
      expect(screen.queryByTestId("app-access-uncompared")).toBeNull();
      expect(screen.getByTestId("app-publication-dialog").textContent).not.toMatch(
        /nothing new|keeps running/,
      );
    }
    // Without its name, it still can't read as Main's.
    await show({ id: "draft" });
    expect(screen.getByText("Not Main")).toBeTruthy();
  });

  it("directs a paused home to resume sync instead of sending it back to Publish app", async () => {
    api.cloudStatus.mockResolvedValue({
      connected: true,
      settled: true,
      workspaceSynced: false,
      workspaceServerUrl: "https://sync.example.test",
    });
    render(
      <OwnerAppReviewDialog
        workspaceId="ws-trip"
        appRoot="trip"
        title="Trip"
        publishOnly
        visible
        onClose={vi.fn()}
        onReopen={vi.fn()}
      />,
    );
    expect((await screen.findByTestId("app-publish-unsynced")).textContent).toContain(
      "Resume sync",
    );
    expect(screen.queryByTestId("app-publish-link")).toBeNull();
  });

  it("reviews exact source and network consequences before approval", async () => {
    render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    await review();
    expect(api.publishOwnerApp.mock.calls.filter(([input]) => input.action === "prepare")).toEqual([
      [
        {
          action: "prepare",
          workspaceId: "ws-trip",
          appRoot: "trip",
          shareId: row.shareId,
          grantId: row.grantId,
        },
      ],
    ]);
    expect(screen.getByTestId("app-publication-source-paths").textContent).toContain(
      "trip/main.tsx",
    );
    expect(
      screen.getByText("The app can use external services and send them data it receives."),
    ).toBeTruthy();
    expect(screen.getByTestId("app-publication-digest").textContent).toBe(prepared.candidateDigest);
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Publish for anyone with the link" }),
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByText("App published. Anyone with the link can open it.");
    expect(api.publishOwnerApp).toHaveBeenCalledWith({
      action: "approve",
      workspaceId: "ws-trip",
      approvalId: prepared.approvalId,
      candidateDigest: prepared.candidateDigest,
    });
  });

  it("says the link's visitors can sign in before the owner publishes an app that asks", async () => {
    render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    await review();
    expect(screen.queryByTestId("app-access-sign-in")).toBeNull();
    cleanup();
    api.publishOwnerApp.mockImplementation(async (request) =>
      request.action === "prepare" ? { ...prepared, signIn: true } : answer(request),
    );
    render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    await review();
    expect(screen.getByTestId("app-access-sign-in").textContent).toContain(
      "People who open a share link can sign in with their email address.",
    );
  });

  it("warns about each file that holds a likely secret token, and still publishes", async () => {
    api.publishOwnerApp.mockImplementation(async (request) =>
      request.action === "prepare"
        ? { ...prepared, likelySecrets: [{ path: "trip/main.tsx", prefix: "ghp_" }] }
        : answer(request),
    );
    render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    await review();
    const warning = screen.getByTestId("app-publication-likely-secrets");
    expect(warning.textContent).toContain("1 file holds a likely secret token");
    expect(warning.textContent).toContain("trip/main.tsx has a GitHub token");
    expect(warning.textContent).not.toContain("trip/style.css");
    await userEvent.setup().click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByText("App published. Anyone with the link can open it.");
  });

  it.each([approvedCollection, "unavailable" as const])(
    "confirms revocation of %s, sends the displayed revision, and keeps the app published",
    async (currentCapability) => {
      let revision = 7;
      api.publishOwnerApp.mockImplementation(async (request) => {
        if (request.action === "list")
          return {
            kind: "listed",
            publications: [
              {
                publicationId: published.publicationId,
                authorityRevision: revision,
                shareId: row.shareId,
                grantId: row.grantId,
                active: true,
                audience: "link" as const,
                datasetCapabilities: [],
                collectionCapability: revision === 7 ? currentCapability : null,
                linkCurrent: true,
                manifestUnavailable: false,
                appRoot: "trip",
                sourceRevision: prepared.sourceRevision,
              },
            ],
            nextCursor: null,
          };
        if (request.action === "revokeCollection") {
          revision++;
          return {
            kind: "collectionRevoked",
            publicationId: published.publicationId,
            authorityRevision: revision,
          };
        }
        return answer(request);
      });
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      if (currentCapability !== "unavailable") {
        expect(screen.getByText("destination (required)")).toBeTruthy();
        expect(
          screen.getByText(
            "People with this share can read every response file and all its fields.",
          ),
        ).toBeTruthy();
      }
      fireEvent.click(
        screen.getByRole("button", { name: "Revoke Collection access for View link to trip" }),
      );
      expect(
        api.publishOwnerApp.mock.calls.some(([input]) => input.action === "revokeCollection"),
      ).toBe(false);
      expect(
        screen.getByText(
          /Saved responses stay in your workspace, and copies already received cannot be removed\./,
        ),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
      await screen.findByText(
        "App Collection access revoked. Prepare the app again to review and restore access.",
      );
      expect(api.publishOwnerApp).toHaveBeenCalledWith({
        action: "revokeCollection",
        workspaceId: "ws-trip",
        publicationId: published.publicationId,
        expectedAuthorityRevision: 7,
      });
      expect(screen.getByRole("button", { name: "Unpublish for View link to trip" })).toBeTruthy();
      await screen.findByText("No Collection access");
      expect(
        screen.queryByRole("button", {
          name: "Revoke Collection access for View link to trip",
        }),
      ).toBeNull();
    },
  );

  it("does not show a late revocation result in another workspace", async () => {
    const pending = deferred<OwnerAppPublicationResult>();
    api.publishOwnerApp.mockImplementation(async (request) => {
      if (request.action === "list")
        return {
          kind: "listed",
          publications:
            request.workspaceId === "ws-trip"
              ? [
                  {
                    publicationId: published.publicationId,
                    authorityRevision: 7,
                    shareId: row.shareId,
                    grantId: row.grantId,
                    active: true,
                    audience: "link" as const,
                    datasetCapabilities: [],
                    collectionCapability: approvedCollection,
                    linkCurrent: true,
                    manifestUnavailable: false,
                    appRoot: "trip",
                    sourceRevision: prepared.sourceRevision,
                  },
                ]
              : [],
          nextCursor: null,
        };
      if (request.action === "revokeCollection") return pending.promise;
      return answer(request);
    });
    const view = render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    await open();
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke Collection access for View link to trip" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    expect((screen.getByRole("button", { name: "Close" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    view.rerender(<OwnerAppPublication workspaceId="ws-other" appRoot="other" />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Review app" }));
    await act(async () =>
      pending.resolve({
        kind: "collectionRevoked",
        publicationId: published.publicationId,
        authorityRevision: 8,
      }),
    );
    expect(
      screen.queryByText(
        "App Collection access revoked. Prepare the app again to review and restore access.",
      ),
    ).toBeNull();
  });

  it.each([undefined, [{ kind: "collection-create", collectionPath: "trip/responses" }]])(
    "refuses malformed or missing capabilities: %j",
    async (capabilities) => {
      api.publishOwnerApp.mockImplementation((request) =>
        request.action === "prepare"
          ? Promise.resolve({ ...prepared, capabilities } as unknown as OwnerAppPublicationResult)
          : answer(request),
      );
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      await userEvent
        .setup()
        .selectOptions(screen.getByLabelText("Publication share link"), "grant-trip");
      await userEvent.setup().click(screen.getByRole("button", { name: "Prepare app" }));
      await screen.findByText(
        "dohc could not verify this app's data access. Prepare the app again.",
      );
      expect(screen.queryByRole("button", { name: "Publish" })).toBeNull();
      expect(api.publishOwnerApp.mock.calls.some(([input]) => input.action === "approve")).toBe(
        false,
      );
      expect(api.publishOwnerApp).toHaveBeenCalledWith({
        action: "cancel",
        workspaceId: "ws-trip",
        approvalId: prepared.approvalId,
      });
    },
  );

  describe("review on this device", () => {
    type LocalRow = Extract<
      OwnerAppPublicationResult,
      { kind: "localListed" }
    >["publications"][number];
    type Capability = Extract<
      OwnerAppPublicationResult,
      { kind: "prepared" }
    >["capabilities"][number];
    const listOperation = {
      operationId: "00000000-0000-4000-8000-000000000003",
      name: "list",
      access: "helper" as const,
      readOnly: true,
      display: { kind: "read" as const, label: "View orders", fields: ["Item", "Status"] },
    };
    const submitOperation = {
      ...datasetCapability.operations[0]!,
      display: { kind: "create" as const, label: "Submit", fields: ["Item", "Quantity"] },
    };
    const approvedAccess = {
      ...datasetCapability,
      operationIds: [listOperation.operationId, submitOperation.operationId],
      operations: [listOperation, submitOperation],
    };
    const localRow = {
      publicationId: "d".repeat(64),
      authorityRevision: 1,
      appRoot: "trip",
      sourceRevision: "b".repeat(64),
      datasetCapability: approvedAccess,
      approved: true,
      active: true,
      versionId: "main",
    };
    const collectionRow = {
      publicationId: "d".repeat(64),
      authorityRevision: 1,
      appRoot: "trip",
      sourceRevision: "b".repeat(64),
      approved: true,
      active: true,
      collectionCapability: approvedCollection,
      pendingCreates: 0,
      versionId: "main",
    };
    const checkedSource = {
      sourceRevision: "b".repeat(64),
      sourcePaths: ["trip/app.publish.json", "trip/main.tsx", "shared/theme.css"],
    };
    type Publication = Extract<
      OwnerAppPublicationResult,
      { kind: "listed" }
    >["publications"][number];
    const unread = "dohc could not read this app's source. trip/main.tsx is waiting to be saved.";
    function local(
      rows: LocalRow[] = [],
      options: {
        revision?: string;
        capabilities?: Capability[];
        change?: NonNullable<Extract<OwnerAppPublicationResult, { kind: "prepared" }>["change"]>;
      } = {},
    ) {
      return async (request: OwnerAppPublicationRequest): Promise<OwnerAppPublicationResult> => {
        if (request.action === "checkLocal")
          return checkedAnswer("trip", rows, {
            ...checkedSource,
            sourceRevision: options.revision ?? checkedSource.sourceRevision,
          });
        if (request.action === "prepareLocal")
          return {
            ...prepared,
            local: true,
            capabilities: options.capabilities ?? [approvedAccess],
            ...(options.change ? { change: options.change } : {}),
          };
        if (request.action === "approve")
          return { ...published, publicationId: localRow.publicationId, local: true };
        if (request.action === "withdraw")
          return {
            kind: "withdrawn",
            publicationId: request.publicationId,
            authorityRevision: request.expectedAuthorityRevision + 1,
          };
        if (request.action === "launchLocal")
          return {
            kind: "localLaunched",
            publicationId: request.publicationId,
            url: "http://127.0.0.1:43123/",
          };
        return answer(request);
      };
    }
    function renderLocal(props: Partial<ComponentProps<typeof OwnerAppPublication>> = {}) {
      return render(
        <OwnerAppPublication
          workspaceId="ws-trip"
          appRoot="trip"
          title="Trip planner"
          {...props}
        />,
      );
    }
    const openLocal = () =>
      userEvent.setup().click(screen.getByRole("button", { name: "Review app" }));
    const stateText = async () => (await screen.findByTestId("app-review-state")).textContent;
    const approveButton = () => screen.getByTestId("app-publication-approve") as HTMLButtonElement;
    const ready = () => waitFor(() => expect(approveButton().disabled).toBe(false));
    const lines = (term: "Reads only" | "Changes data") =>
      Array.from(
        within(screen.getByTestId("app-access")).getByText(term).parentElement?.children ?? [],
        (line) => line.textContent,
      ).slice(1);
    const dialog = () => screen.queryByTestId("app-publication-dialog");

    it("shows a failed source check of an approved app in place, and Try again checks again", async () => {
      const reportError = vi.fn();
      const answers = local([localRow]);
      let fail = true;
      api.publishOwnerApp.mockImplementation(async (request) => {
        if (request.action === "checkLocal" && fail)
          return checkedAnswer("trip", [localRow], unread);
        return answers(request);
      });
      renderLocal({ reportError });
      await openLocal();
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(unread);
      expect(screen.getByRole("button", { name: "Remove approval" })).toBeTruthy();
      expect(reportError).not.toHaveBeenCalled();
      fail = false;
      await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(actions("checkLocal")).toHaveLength(2);
    });

    it("asks for a first approval, shows what the app reaches, and approves and opens it", async () => {
      const onLocalChange = vi.fn();
      api.publishOwnerApp.mockImplementation(local());
      renderLocal({ onLocalChange });
      await openLocal();
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { level: 2, name: "Trip planner" }),
      );
      expect(await stateText()).toBe(
        "Approve this app to run it on this device.In a private home, saved edits can appear here automatically with the same access.",
      );
      await ready();
      expect(approveButton().textContent).toBe("Approve and open");
      expect(actions("prepareLocal")).toEqual([
        { action: "prepareLocal", workspaceId: "ws-trip", appRoot: "trip", versionId: "main" },
      ]);
      expect(actions("checkLocal")).toEqual([
        { action: "checkLocal", workspaceId: "ws-trip", appRoot: "trip", versionId: "main" },
      ]);
      const access = screen.getByTestId("app-access");
      expect(within(access).getByText("Orders")).toBeTruthy();
      expect(lines("Reads only")).toEqual(["Reads recordsItem, Status"]);
      expect(lines("Changes data")).toEqual(["Adds recordsItem, Quantity"]);
      expect(within(access).queryByText("New")).toBeNull();
      expect(screen.getByTestId("app-access-boundary").textContent).toBe(
        "Uses only this Collection's approved actions. It cannot read other workspace files.",
      );
      expect(access.textContent).toContain("It can send what it receives to other websites.");
      expect(screen.getByRole("heading", { name: "What it can reach" })).toBeTruthy();
      expect(await screen.findByRole("heading", { name: "Publish" })).toBeTruthy();
      expect(screen.getByTestId("app-publish-link-state").textContent).toBe(
        "Uses files outside its folder",
      );
      expect(screen.queryByRole("button", { name: "Remove approval" })).toBeNull();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
      expect(screen.queryByText("That share isn't available anymore.")).toBeNull();
      await userEvent.setup().click(approveButton());
      await waitFor(() => expect(dialog()).toBeNull());
      expect(actions("approve")).toEqual([
        {
          action: "approve",
          workspaceId: "ws-trip",
          approvalId: prepared.approvalId,
          candidateDigest: prepared.candidateDigest,
        },
      ]);
      expect(onLocalChange).toHaveBeenCalled();
      expect(actions("cancel")).toEqual([]);
      expect(actions("launchLocal")).toEqual([]);
      expect(api.openExternalUrl).not.toHaveBeenCalled();
    });

    it.each(["approve", "discard"] as const)(
      "shows the staged review when the app's Collection is new, and closes after you %s it",
      async (choice) => {
        const stage = {
          stageId: "00000000-0000-4000-8000-000000000009",
          appRoot: "trip",
          reviewDigest: "d".repeat(64),
          createdAtMs: 1,
          sourceRevision: checkedSource.sourceRevision,
          sourcePaths: checkedSource.sourcePaths,
          likelySecrets: [],
          collections: [
            {
              datasetId: "00000000-0000-4000-8000-00000000000a",
              name: "Trips",
              datasetPath: "trip/data/trips",
              action: "create" as const,
              targetRevision: 1,
              targetRevisionSha256: "e".repeat(64),
              applied: false,
            },
          ],
          capabilities: [],
          externalNetwork: true as const,
        } satisfies StagedSummary;
        const answers = local();
        api.publishOwnerApp.mockImplementation(async (request) => {
          if (request.action === "prepareLocal") return { kind: "staged", stage };
          if (request.action === "approveStaged")
            return {
              kind: "stagedApproved",
              stageId: stage.stageId,
              publicationId: localRow.publicationId,
              authorityRevision: 1,
              collectionsApplied: [
                {
                  datasetId: stage.collections[0]!.datasetId,
                  action: "create",
                  revision: 1,
                  revisionSha256: "e".repeat(64),
                },
              ],
            };
          if (request.action === "discardStaged")
            return { kind: "stagedDiscarded", stageId: stage.stageId };
          return answers(request);
        });
        const onCollectionsChange = vi.fn();
        renderLocal({ onCollectionsChange });
        await openLocal();
        expect(await screen.findByText("Review 1 new list and approve this app.")).toBeTruthy();
        expect(
          within(screen.getByTestId("staged-app-collections")).getByText("Trips"),
        ).toBeTruthy();
        expect(screen.queryByText(/could not prepare this app/)).toBeNull();
        const approve = screen.getByTestId("staged-app-approve") as HTMLButtonElement;
        await waitFor(() => expect(approve.disabled).toBe(false));
        // One preparation answered with the staged review, and nothing staged it again.
        expect(actions("prepareLocal")).toHaveLength(1);
        expect(actions("stage")).toEqual([]);
        if (choice === "approve") {
          await userEvent.setup().click(approve);
          await waitFor(() => expect(dialog()).toBeNull());
          expect(actions("approveStaged")).toEqual([
            expect.objectContaining({
              action: "approveStaged",
              workspaceId: "ws-trip",
              stageId: stage.stageId,
              reviewDigest: stage.reviewDigest,
            }),
          ]);
          expect(onCollectionsChange).toHaveBeenCalled();
        } else {
          // Discarding closes the review: the Collection is still new, so reopening would stage it again.
          await userEvent.setup().click(screen.getByTestId("staged-app-discard"));
          await waitFor(() => expect(dialog()).toBeNull());
          expect(actions("discardStaged")).toEqual([
            expect.objectContaining({ action: "discardStaged", stageId: stage.stageId }),
          ]);
          expect(actions("prepareLocal")).toHaveLength(1);
        }
      },
    );

    it("marks newly added fields when changed source widens createFields on an existing operation", async () => {
      const restrictedSubmit = {
        ...submitOperation,
        display: { kind: "create" as const, label: "Submit", fields: ["Item"] },
      };
      const narrowApproval = {
        ...approvedAccess,
        operations: [listOperation, restrictedSubmit],
        createFields: [
          {
            operationId: submitOperation.operationId,
            fieldIds: ["00000000-0000-4000-8000-000000000010"],
          },
        ],
      };
      api.publishOwnerApp.mockImplementation(
        local([{ ...localRow, datasetCapability: narrowApproval }], {
          revision: "e".repeat(64),
          capabilities: [approvedAccess],
          change: { adds: ['fill in Quantity with "submit" in Orders'], drops: [] },
        }),
      );
      renderLocal();
      await openLocal();
      await ready();
      const pending = screen.getByTestId("app-access-pending");
      expect(pending.textContent).toContain("Adds recordsItem, QuantityNew");
      expect(within(pending).getAllByText("New")).toHaveLength(1);
      // What the app may use now stays apart, unmarked.
      expect(lines("Changes data")).toEqual(["Adds recordsItem"]);
      expect(within(screen.getByTestId("app-access")).queryByText("New")).toBeNull();
    });

    describe("while a change waits", () => {
      const wide = [approvedAccess];
      const narrow = [
        {
          ...approvedAccess,
          operationIds: [listOperation.operationId],
          operations: [listOperation],
        },
      ];
      const approvedFor = (
        capability: Capability,
        accessApproval: LocalRow["accessApproval"] = { by: "person", atMs: Date.now() },
      ) =>
        // Main parses both sides, which sorts their actions.
        ({
          ...localRow,
          datasetCapability: parseAppDatasetCapability(capability),
          accessApproval,
        }) as LocalRow;
      const access = () => screen.getByTestId("app-access");
      const same = { adds: [], drops: [] };
      const changed = (options: Parameters<typeof local>[1], row = approvedFor(wide[0]!)) =>
        api.publishOwnerApp.mockImplementation(
          local([row], { revision: "e".repeat(64), ...options }),
        );

      it("shows all the active approval allows when the edited source asks for less", async () => {
        changed({ capabilities: narrow, change: { adds: [], drops: ['run "submit" in Orders'] } });
        renderLocal();
        await openLocal();
        await ready();
        expect(access().textContent).toContain("Adds records");
        const pending = screen.getByTestId("app-access-pending");
        expect(pending.textContent).toContain("Reads records");
        expect(pending.textContent).not.toContain("Adds records");
        expect(pending.textContent).toContain('Can no longer run "submit" in Orders');
        expect(screen.getByRole("heading", { name: "Waiting for your approval" })).toBeTruthy();
      });

      it("keeps showing it when the edited source doesn't build", async () => {
        const answers = local([approvedFor(wide[0]!)], { revision: "e".repeat(64) });
        api.publishOwnerApp.mockImplementation(async (request) => {
          if (request.action === "prepareLocal") throw new Error("trip/main.tsx has a mistake.");
          return answers(request);
        });
        renderLocal();
        await openLocal();
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("trip/main.tsx has a mistake.");
        expect(screen.getByTestId("app-access-pending").contains(alert)).toBe(true);
        expect(access().textContent).toContain("Adds records");
        expect(approveButton().disabled).toBe(true);
        expect(screen.getByRole("button", { name: "Remove approval" })).toBeTruthy();
      });

      it("shows one list when the change asks for the same access", async () => {
        // The approval came without each action's details, which decides nothing here.
        const bare = parseAppDatasetCapability(wide[0]!);
        const operations = bare.operations.map(({ display: _, ...rest }) => rest);
        changed({ change: same }, approvedFor({ ...bare, operations }));
        renderLocal();
        await openLocal();
        await ready();
        expect(screen.queryByTestId("app-access-pending")).toBeNull();
        expect(await stateText()).toContain("It asks for nothing new.");
      });

      it("says a list's rules changed when no action or field shows it", async () => {
        changed({ change: { adds: ["use the changed rules of Orders"], drops: [] } });
        renderLocal();
        await openLocal();
        await ready();
        expect(screen.getByTestId("app-access-pending").textContent).toContain(
          "Can also use the changed rules of Orders",
        );
        expect(await stateText()).not.toContain("nothing new");
      });

      it("shows what the app asks for when main couldn't compare it, and holds the approval", async () => {
        changed({});
        renderLocal();
        await openLocal();
        expect(await screen.findByTestId("app-access-uncompared")).toBeTruthy();
        expect(screen.getByTestId("app-access-pending")).toBeTruthy();
        expect(approveButton().disabled).toBe(true);
      });

      it("says the approved version stopped instead of that it keeps running", async () => {
        changed({ change: { adds: ["use the changed rules of Orders"], drops: [] } }, {
          ...approvedFor(wide[0]!),
          active: false,
        } as LocalRow);
        renderLocal();
        await openLocal();
        await ready();
        expect(await stateText()).toContain("The approved version has stopped.");
        expect(await stateText()).not.toContain("keeps running");
      });

      it("offers the same source for approval once its Collection's rules changed", async () => {
        const answers = local([approvedFor(wide[0]!)], {
          change: { adds: ["use the changed rules of Orders"], drops: [] },
        });
        api.publishOwnerApp.mockImplementation(async (request) =>
          request.action === "checkLocal"
            ? checkedAnswer("trip", [approvedFor(wide[0]!)], checkedSource, {
                collectionsChanged: true,
              })
            : answers(request),
        );
        renderLocal();
        await openLocal();
        await ready();
        expect(await stateText()).toContain(
          "A Collection this app uses changed since it was approved.",
        );
        expect(approveButton().textContent).toBe("Approve changes");
        await userEvent.setup().click(approveButton());
        await waitFor(() => expect(dialog()).toBeNull());
        expect(actions("approve")).toHaveLength(1);
      });

      it("reads the approval again when it changes elsewhere, keeping the list on screen", async () => {
        const listeners = new Set<(event: { workspaceId: string }) => void>();
        api.onLocalAppsChanged.mockImplementation((listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        });
        let rows = [approvedFor(wide[0]!)];
        api.publishOwnerApp.mockImplementation(async (request) => local(rows)(request));
        renderLocal();
        await openLocal();
        await waitFor(() => expect(access().textContent).toContain("Adds records"));
        rows = [approvedFor(narrow[0]!)];
        act(() => listeners.forEach((listener) => listener({ workspaceId: "ws-trip" })));
        expect(access().textContent).toContain("Reads records");
        await waitFor(() => expect(access().textContent).not.toContain("Adds records"));
      });

      describe("when the approval moves while the card is open", () => {
        const wider = { adds: ['run "submit" in Orders'], drops: [] };
        const listen = () => {
          const listeners = new Set<(event: { workspaceId: string }) => void>();
          api.onLocalAppsChanged.mockImplementation((listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          });
          return () =>
            act(() => listeners.forEach((listener) => listener({ workspaceId: "ws-trip" })));
        };
        const later = <Value,>() => {
          let resolve!: (value: Value) => void;
          const promise = new Promise<Value>((done) => (resolve = done));
          return { promise, resolve };
        };
        const before = approvedFor(wide[0]!);
        const after = { ...approvedFor(narrow[0]!), authorityRevision: 2 } as LocalRow;
        const secondId = "00000000-0000-4000-8000-0000000000bb";

        it("compares again before it lets anyone approve", async () => {
          const moved = listen();
          let now = before;
          const hold = later<void>();
          api.publishOwnerApp.mockImplementation(async (request) => {
            if (request.action === "checkLocal" && now === after) await hold.promise;
            const result = await local([now], {
              revision: "e".repeat(64),
              change: now === before ? same : wider,
            })(request);
            return result.kind === "prepared" && now === after
              ? { ...result, approvalId: secondId }
              : result;
          });
          renderLocal();
          await openLocal();
          await ready();
          expect(await stateText()).toContain("It asks for nothing new.");
          now = after;
          moved();
          expect(approveButton().disabled).toBe(true);
          await act(async () => hold.resolve());
          expect((await screen.findByTestId("app-access-pending")).textContent).toContain(
            'Can also run "submit" in Orders',
          );
          expect(await stateText()).not.toContain("nothing new");
          await ready();
          await userEvent.setup().click(approveButton());
          expect(actions("approve")).toMatchObject([{ approvalId: secondId }]);
          expect(actions("cancel")).toMatchObject([{ approvalId: prepared.approvalId }]);
        });

        it("drops a slow comparison that lands after a newer check", async () => {
          const moved = listen();
          let now = before;
          const slow = later<void>();
          let builds = 0;
          api.publishOwnerApp.mockImplementation(async (request) => {
            const change = now === before ? same : wider;
            if (request.action === "prepareLocal" && ++builds === 1) await slow.promise;
            const result = await local([now], { revision: "e".repeat(64), change })(request);
            return result.kind === "prepared" && now === after && change === wider
              ? { ...result, approvalId: secondId }
              : result;
          });
          renderLocal();
          await openLocal();
          await waitFor(() => expect(actions("prepareLocal")).toHaveLength(1));
          now = after;
          moved();
          await waitFor(() => expect(actions("checkLocal")).toHaveLength(2));
          await act(async () => slow.resolve());
          expect((await screen.findByTestId("app-access-pending")).textContent).toContain(
            'Can also run "submit" in Orders',
          );
          await ready();
          await userEvent.setup().click(approveButton());
          expect(actions("approve")).toMatchObject([{ approvalId: secondId }]);
        });

        it("says a comparison failed, and makes it again, instead of calling it more access", async () => {
          const row = approvedFor(wide[0]!);
          let change: typeof same | undefined;
          api.publishOwnerApp.mockImplementation(async (request) =>
            local([row], { revision: "e".repeat(64), change })(request),
          );
          renderLocal();
          await openLocal();
          const failed = await screen.findByTestId("app-access-uncompared");
          expect(failed.textContent).toContain("couldn’t compare");
          expect(approveButton().disabled).toBe(true);
          change = same;
          await userEvent.setup().click(within(failed).getByRole("button", { name: "Try again" }));
          await waitFor(() => expect(screen.queryByTestId("app-access-uncompared")).toBeNull());
          expect(actions("prepareLocal")).toHaveLength(2);
        });

        it("tells Main which approval a staged review was compared with", async () => {
          const moved = listen();
          const hold = later<void>();
          let checks = 0;
          const staged = {
            stageId: "00000000-0000-4000-8000-000000000009",
            appRoot: "trip",
            reviewDigest: "d".repeat(64),
            createdAtMs: 1,
            sourceRevision: checkedSource.sourceRevision,
            sourcePaths: checkedSource.sourcePaths,
            likelySecrets: [],
            collections: [],
            capabilities: [],
            change: wider,
            approvalRevision: 7,
            externalNetwork: true as const,
          } satisfies StagedSummary;
          const answers = local([before]);
          api.publishOwnerApp.mockImplementation(async (request) => {
            if (request.action === "checkLocal") {
              if (++checks === 2) await hold.promise;
              return checkedAnswer("trip", [before], checkedSource, { staged });
            }
            return answers(request);
          });
          renderLocal();
          await openLocal();
          const approve = (await screen.findByTestId("staged-app-approve")) as HTMLButtonElement;
          await waitFor(() => expect(approve.disabled).toBe(false));
          moved();
          expect(approve.disabled).toBe(true);
          await act(async () => hold.resolve());
          await waitFor(() => expect(approve.disabled).toBe(false));
          await userEvent.setup().click(approve);
          expect(actions("approveStaged")).toMatchObject([{ approvalRevision: 7 }]);
        });

        it("says it couldn't compare an earlier version, and reviews that one again", async () => {
          const publicationId = "9".repeat(64);
          let change: typeof wider | undefined;
          const answers = local([before]);
          api.publishOwnerApp.mockImplementation(async (request) => {
            if (request.action === "checkLocal")
              return checkedAnswer("trip", [before], checkedSource, {
                history: [{ publicationId, sourceRevision: "9".repeat(64), savedAtMs: 1 }] as never,
              });
            if (request.action === "reviewReactivation")
              return { ...prepared, local: true, capabilities: [approvedAccess], change };
            return answers(request);
          });
          const user = userEvent.setup();
          renderLocal();
          await openLocal();
          await user.click(await screen.findByRole("button", { name: "Review" }));
          await screen.findByRole("heading", { name: "Restore earlier version" });
          const failed = screen.getByTestId("app-access-uncompared");
          expect(approveButton().disabled).toBe(true);
          change = wider;
          await user.click(within(failed).getByRole("button", { name: "Try again" }));
          await waitFor(() =>
            expect(access().textContent).toContain('Can also run "submit" in Orders'),
          );
          expect(screen.getByRole("heading", { name: "Restore earlier version" })).toBeTruthy();
          expect(approveButton().disabled).toBe(false);
          expect(screen.queryByTestId("app-access-uncompared")).toBeNull();
          expect(actions("reviewReactivation")).toMatchObject([
            { publicationId },
            { publicationId },
          ]);
          expect(actions("cancel")).toContainEqual(
            expect.objectContaining({ approvalId: prepared.approvalId }),
          );
        });

        it("names what an earlier version changes, and leaves that review once the approval moves", async () => {
          const moved = listen();
          let now = before;
          let change: typeof wider | typeof same = wider;
          const answers = local([before]);
          api.publishOwnerApp.mockImplementation(async (request) => {
            if (request.action === "checkLocal")
              return checkedAnswer("trip", [now], checkedSource, {
                history: [
                  { publicationId: "9".repeat(64), sourceRevision: "9".repeat(64), savedAtMs: 1 },
                ] as never,
              });
            if (request.action === "reviewReactivation")
              return { ...prepared, local: true, capabilities: [approvedAccess], change };
            return answers(request);
          });
          const user = userEvent.setup();
          renderLocal();
          await openLocal();
          await user.click(await screen.findByRole("button", { name: "Review" }));
          await screen.findByRole("heading", { name: "Restore earlier version" });
          expect(access().textContent).toContain('Can also run "submit" in Orders');
          await user.click(screen.getByRole("button", { name: "Back" }));
          change = same;
          await user.click(await screen.findByRole("button", { name: "Review" }));
          await screen.findByRole("heading", { name: "Restore earlier version" });
          expect(within(access()).queryByTestId("app-access-change")).toBeNull();
          expect(screen.queryByTestId("app-access-uncompared")).toBeNull();
          now = after;
          moved();
          expect(approveButton().disabled).toBe(true);
          await waitFor(() =>
            expect(screen.queryByRole("heading", { name: "Restore earlier version" })).toBeNull(),
          );
          expect(screen.getByRole("alert").textContent).toContain("approval changed");
        });
      });

      it.each([undefined, true] as const)(
        "says it couldn't check the app's Collections instead of that it runs, rules changed %s",
        async (collectionsChanged) => {
          let unchecked = true;
          const row = approvedFor(wide[0]!);
          const answers = local([row], { change: same });
          api.publishOwnerApp.mockImplementation(async (request) =>
            request.action === "checkLocal"
              ? checkedAnswer("trip", [row], checkedSource, {
                  ...(collectionsChanged ? { collectionsChanged } : {}),
                  ...(unchecked ? { collectionsUnchecked: true } : {}),
                })
              : answers(request),
          );
          renderLocal();
          await openLocal();
          expect(await stateText()).toContain("couldn’t check");
          expect(await stateText()).not.toMatch(
            /Approved on this device|keeps running|nothing new/,
          );
          expect(access().textContent).toContain("Adds records");
          unchecked = false;
          await userEvent.setup().click(
            within(screen.getByTestId("app-review-state")).getByRole("button", {
              name: "Try again",
            }),
          );
          await waitFor(async () => expect(await stateText()).not.toContain("couldn’t check"));
          expect(actions("checkLocal")).toHaveLength(2);
        },
      );
    });

    it.each([
      [{ by: "person" as const, atMs: Date.now() }, /^You approved this access · Today, /],
      [{ by: "agent" as const, atMs: Date.now() }, /^An agent approved this access · Today, /],
      [{ by: "agent" as const }, /^An agent approved this access$/],
      [{ by: "unknown" as const }, /^Approved from the command line or an earlier dohc$/],
    ])("says who gave the app its access: %o", async (accessApproval, words) => {
      api.publishOwnerApp.mockImplementation(local([{ ...localRow, accessApproval }]));
      renderLocal();
      await openLocal();
      expect((await screen.findByTestId("app-access-approver")).textContent).toMatch(words);
    });

    it("keeps an unconfirmed removal distinct from success and retries at its ending revision", async () => {
      const reportError =
        vi.fn<(fallback: string, error: unknown, retry: (() => void) | null) => void>();
      let ended = false;
      const answers = local();
      api.publishOwnerApp.mockImplementation(async (request) => {
        if (request.action === "checkLocal")
          return checkedAnswer(
            "trip",
            [
              ended
                ? {
                    ...collectionRow,
                    authorityRevision: 2,
                    approved: false,
                    active: false,
                    pendingCreates: 1,
                  }
                : collectionRow,
            ],
            checkedSource,
          );
        if (request.action === "withdraw") {
          ended = true;
          return request.expectedAuthorityRevision === 1
            ? {
                kind: "withdrawalUnconfirmed",
                publicationId: collectionRow.publicationId,
                authorityRevision: 2,
                unresolvedCreates: 2,
              }
            : {
                kind: "withdrawn",
                publicationId: collectionRow.publicationId,
                authorityRevision: 2,
              };
        }
        return answers(request);
      });
      renderLocal({ reportError });
      await openLocal();
      await stateText();
      await userEvent.setup().click(screen.getByRole("button", { name: "Remove approval" }));
      await waitFor(() => expect(reportError).toHaveBeenCalledTimes(1));
      expect(reportError).toHaveBeenCalledWith(
        "dohc removed this app's approval but has not confirmed whether 2 responses were saved.",
        undefined,
        expect.any(Function),
      );
      await screen.findByText("1 response not yet confirmed");
      const rowRetry = () =>
        within(screen.getByText("1 response not yet confirmed").parentElement!).getByRole(
          "button",
          { name: "Try again" },
        ) as HTMLButtonElement;
      expect(screen.queryByText(/Its data is not active here/)).toBeNull();
      await act(async () => reportError.mock.calls[0]![2]!());
      await waitFor(() => expect(actions("withdraw")).toHaveLength(2));
      expect(actions("withdraw").at(-1)).toEqual({
        action: "withdraw",
        workspaceId: "ws-trip",
        publicationId: collectionRow.publicationId,
        expectedAuthorityRevision: 2,
      });
      await waitFor(() => expect(rowRetry().disabled).toBe(false));
      await userEvent.setup().click(rowRetry());
      await waitFor(() => expect(actions("withdraw")).toHaveLength(3));
      expect(actions("withdraw").at(-1)).toEqual({
        action: "withdraw",
        workspaceId: "ws-trip",
        publicationId: collectionRow.publicationId,
        expectedAuthorityRevision: 2,
      });
    });

    it("refuses and cancels a candidate that is not this app's local one", async () => {
      const reportError = vi.fn();
      const answers = local();
      api.publishOwnerApp.mockImplementation(async (request) =>
        request.action === "prepareLocal" ? { ...prepared, appRoot: "other" } : answers(request),
      );
      renderLocal({ reportError });
      await openLocal();
      expect((await screen.findByRole("alert")).textContent).toContain(
        "dohc could not prepare this app.",
      );
      expect(reportError).not.toHaveBeenCalled();
      expect(actions("cancel")).toEqual([
        { action: "cancel", workspaceId: "ws-trip", approvalId: prepared.approvalId },
      ]);
      expect(approveButton().disabled).toBe(true);
    });

    it("tells whether the approval is current, checking again on focus and when this workspace's apps change", async () => {
      let revision = checkedSource.sourceRevision;
      let staged = false;
      let sourceFails = false;
      let checkFails = false;
      const listeners = new Set<(event: { workspaceId: string }) => void>();
      api.onLocalAppsChanged.mockImplementation((listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      });
      const answers = local([localRow]);
      api.publishOwnerApp.mockImplementation(async (request) => {
        if (request.action === "checkLocal") {
          if (checkFails) throw new Error("dohc could not read this computer's app approvals.");
          return checkedAnswer(
            "trip",
            [localRow],
            sourceFails
              ? "dohc could not read this app's source. app.publish.json is not valid JSON."
              : { ...checkedSource, sourceRevision: revision },
            staged ? { staged: { appRoot: "trip" } as StagedSummary } : {},
          );
        }
        return answers(request);
      });
      const appsChanged = (workspaceId: string) =>
        act(() => listeners.forEach((listener) => listener({ workspaceId })));
      const status = () => screen.getByTestId("app-review-status").textContent;

      render(<ReviewStatusProbe workspaceId="ws-trip" appRoot="trip" />);
      await waitFor(() => expect(status()).toBe("approved"));
      expect(actions("checkLocal")).toEqual([
        {
          action: "checkLocal",
          workspaceId: "ws-trip",
          appRoot: "trip",
          versionId: "main",
          sourceIfApproved: true,
        },
      ]);

      revision = "e".repeat(64);
      act(() => void window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(status()).toBe("changed"));

      revision = checkedSource.sourceRevision;
      await appsChanged("ws-other");
      expect(actions("checkLocal")).toHaveLength(2);
      await appsChanged("ws-trip");
      await waitFor(() => expect(status()).toBe("approved"));

      sourceFails = true;
      act(() => void window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(status()).toBe("review"));
      staged = true;
      act(() => void window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(status()).toBe("changed"));
      checkFails = true;
      act(() => void window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(status()).toBe("review"));
    });

    it("checks the approval again once a change in the app's folder settles, as an agent's edit makes", async () => {
      let revision = checkedSource.sourceRevision;
      const listeners = new Set<(event: { workspaceId?: string; paths?: string[] }) => void>();
      api.onWorkspaceActivity.mockImplementation((listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      });
      const answers = local([localRow]);
      api.publishOwnerApp.mockImplementation(async (request) =>
        request.action === "checkLocal"
          ? checkedAnswer("trip", [localRow], { ...checkedSource, sourceRevision: revision })
          : answers(request),
      );
      const activity = (event: { workspaceId?: string; paths?: string[] }) =>
        act(() => listeners.forEach((listener) => listener(event)));
      const status = () => screen.getByTestId("app-review-status").textContent;

      render(<ReviewStatusProbe workspaceId="ws-trip" appRoot="trip" />);
      await waitFor(() => expect(status()).toBe("approved"));
      expect(actions("checkLocal")).toHaveLength(1);

      revision = "e".repeat(64);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        activity({ workspaceId: "ws-trip", paths: ["trip-notes/a.md", "other/App.tsx"] });
        activity({ workspaceId: "ws-other", paths: ["trip/src/App.tsx"] });
        activity({ workspaceId: "ws-trip", paths: ["trip/src/App.tsx"] });
        await act(async () => void vi.advanceTimersByTime(500));
        activity({ workspaceId: "ws-trip", paths: ["trip/src/App.tsx"] });
        await act(async () => void vi.advanceTimersByTime(999));
        expect(actions("checkLocal")).toHaveLength(1);
        await act(async () => void vi.advanceTimersByTime(1));
      } finally {
        vi.useRealTimers();
      }
      await waitFor(() => expect(status()).toBe("changed"));
      expect(actions("checkLocal")).toHaveLength(2);
    });

    describe("Publish box", () => {
      const inFolder = checkedAnswer("trip", [localRow], {
        ...checkedSource,
        sourcePaths: ["trip/app.publish.json", "trip/main.tsx"],
      });
      const created = {
        shareId: "share-new",
        grantId: "grant-new",
        selector: { paths: ["trip"], versionId: null },
        access: "view" as const,
        bearerWarning:
          "This URL is a bearer credential at view access, usable by anyone who holds it.",
      };
      const linkPublication = (
        sourceRevision: string,
        publicationId = published.publicationId,
      ) => ({
        ...datasetRow,
        publicationId,
        shareId: created.shareId,
        grantId: created.grantId,
        datasetCapabilities: [],
        sourceRevision,
      });
      function publishBox(
        options: {
          links?: ListRelayShareLinksResult["links"];
          listed?: () => Publication[];
          prepare?: (request: OwnerAppPublicationRequest) => Promise<OwnerAppPublicationResult>;
        } = {},
      ) {
        api.listRelayShareLinks.mockResolvedValue({ ...page, links: options.links ?? [] });
        const base = local([localRow]);
        api.publishOwnerApp.mockImplementation(async (request) => {
          if (request.action === "checkLocal") return inFolder;
          if (request.action === "list")
            return { kind: "listed", publications: options.listed?.() ?? [], nextCursor: null };
          if (request.action === "createLink")
            return { kind: "linkCreated", ...created, url: "https://share.example.org/s/new#key" };
          if (request.action === "prepare") return options.prepare?.(request) ?? prepared;
          if (request.action === "approve") return published;
          return base(request);
        });
      }
      const linkRow = () => screen.getByTestId("app-publish-link");

      it("shows the folder scope before either Create link action", async () => {
        publishBox();
        renderLocal();
        await openLocal();
        await within(linkRow()).findByRole("button", { name: "Create link" });
        expect(linkRow().textContent).toContain("files in trip");
        await userEvent.setup().click(screen.getByRole("button", { name: "Manage publications" }));
        await screen.findByRole("button", { name: "Create view link" });
        expect(screen.getByText(/files in trip/)).toBeTruthy();
        expect(actions("createLink")).toEqual([]);
        expect(actions("approve")).toEqual([]);
      });

      it("reuses a view link to exactly the app folder and says anyone who has it can open the app", async () => {
        publishBox({ links: [row] });
        renderLocal();
        await openLocal();
        const publish = await within(await screen.findByTestId("app-publish-link")).findByRole(
          "button",
          { name: "Publish" },
        );
        await waitFor(() => expect((publish as HTMLButtonElement).disabled).toBe(false));
        await userEvent.setup().click(publish);
        await screen.findByRole("heading", { name: "Publish for anyone with the link" });
        expect(actions("createLink")).toEqual([]);
        expect(actions("prepare")[0]).toMatchObject({ shareId: row.shareId, grantId: row.grantId });
        expect(screen.getByTestId("app-publication-link-note").textContent).toBe(
          "Uses your existing view link to trip. Anyone who has it can open the app.",
        );
      });

      it("says copied app links open a stored revision that replaces the live one", async () => {
        const link = { shareId: row.shareId, grantId: row.grantId };
        const live = { ...linkPublication("e".repeat(64), "f".repeat(64)), ...link };
        const stored = {
          ...linkPublication(checkedSource.sourceRevision),
          ...link,
          active: false,
          authorityRevision: 2,
        };
        publishBox({ links: [row], listed: () => [live, stored] });
        renderLocal();
        await openLocal();
        const update = await within(linkRow()).findByRole("button", { name: "Publish changes" });
        await waitFor(() => expect((update as HTMLButtonElement).disabled).toBe(false));
        await userEvent.setup().click(update);
        await screen.findByRole("heading", { name: "Republish this revision" });
        expect(screen.getByTestId("app-publication-link-note").textContent).toContain(
          "or an app link copied before, get the new version",
        );
      });

      it("says when the source changed since publishing, and Publish changes leaves replacing the old revision to the server", async () => {
        const old = linkPublication("e".repeat(64), "f".repeat(64));
        let rows: Publication[] = [old];
        publishBox({
          links: [{ ...row, shareId: created.shareId, grantId: created.grantId }],
          listed: () => rows,
        });
        renderLocal();
        await openLocal();
        await waitFor(() =>
          expect(screen.getByTestId("app-publish-link-state").textContent).toBe(
            "Changes not published",
          ),
        );
        const publish = within(linkRow()).getByRole("button", { name: "Publish changes" });
        await waitFor(() => expect((publish as HTMLButtonElement).disabled).toBe(false));
        await userEvent.setup().click(publish);
        await screen.findByRole("heading", { name: "Publish for anyone with the link" });
        expect(actions("prepare")[0]).toMatchObject({ shareId: "share-new", grantId: "grant-new" });
        rows = [linkPublication(checkedSource.sourceRevision)];
        await userEvent.setup().click(screen.getByRole("button", { name: "Publish" }));
        await screen.findByText("Changes published.");
        expect(actions("withdraw")).toEqual([]);
        await waitFor(() =>
          expect(screen.getByTestId("app-publish-link-state").textContent).toBe("Published"),
        );
      });
    });
  });
});

it("refuses a link read on an action two Collections share, and says why", async () => {
  vi.stubGlobal("dohcDesktop", api);
  const read = {
    operationId: "00000000-0000-4000-8000-000000000003",
    name: "records.list",
    access: "helper" as const,
    readOnly: true,
    fields: [{ fieldId: "00000000-0000-4000-8000-000000000004", name: "Name" }],
  };
  const first = { ...datasetCapability, operationIds: [read.operationId], operations: [read] };
  const second = {
    ...first,
    datasetId: "00000000-0000-4000-8000-000000000020",
    name: "Volunteers",
  };
  api.publishOwnerApp.mockImplementation(async (request) =>
    request.action === "prepare" ? { ...prepared, capabilities: [first, second] } : answer(request),
  );
  try {
    render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    await review();
    const choices = screen.getAllByRole("checkbox", {
      name: "Let anyone with the link use records.list",
    }) as HTMLInputElement[];
    expect(choices).toHaveLength(2);
    expect(choices.every((choice) => choice.disabled)).toBe(true);
    for (const choice of choices)
      expect(
        document.getElementById(choice.getAttribute("aria-describedby") ?? "")?.textContent,
      ).toContain("the same ID");
    expect(
      screen.getAllByText(
        "dohc can't open records.list to the link, because another of this app's Collections has an action with the same ID.",
      ),
    ).toHaveLength(2);
    expect(screen.queryByText(/^Ticked reads/)).toBeNull();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    api.publishOwnerApp.mockImplementation(answer);
  }
});

it.each([false, true])(
  "shows an operator takedown reason and removes republishing, with current link %s",
  async (linkCurrent) => {
    vi.stubGlobal("dohcDesktop", api);
    api.publishOwnerApp.mockImplementation(async (request) =>
      request.action === "list"
        ? {
            kind: "listed",
            publications: [
              {
                ...datasetRow,
                active: false,
                linkCurrent,
                operatorTakedown: {
                  actor: "operator",
                  disabledAtMs: 30,
                  reason: "Confirmed phishing",
                },
              },
            ],
            nextCursor: null,
          }
        : answer(request),
    );
    try {
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      await screen.findByText("Confirmed phishing");
      expect(screen.getByText(/Disabled by server operator/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Review and republish" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Unpublish for View link to trip" })).toBeNull();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.publishOwnerApp.mockImplementation(answer);
    }
  },
);

// Staging creates the island's Collections, so only a first review stages it; a changed island prepares directly.
it.each([
  { source: "unchanged", sourceRevision: prepared.sourceRevision, prepares: [], approves: false },
  { source: "changed", sourceRevision: "e".repeat(64), prepares: ["prepareLocal"], approves: true },
])(
  "an approved island with $source source isn't staged again",
  async ({ sourceRevision, prepares, approves }) => {
    const requests: OwnerAppPublicationRequest[] = [];
    api.publishOwnerApp.mockImplementation(async (request) => {
      requests.push(request);
      if (request.action === "checkLocal")
        return checkedAnswer(
          "workshop-island",
          [
            {
              publicationId: published.publicationId,
              authorityRevision: 1,
              appRoot: "workshop-island",
              sourceRevision: prepared.sourceRevision,
              datasetCapabilities: [],
              approved: true,
              active: true,
              versionId: "main",
            },
          ],
          { sourceRevision, sourcePaths: ["workshop-island/index.tsx"] },
        );
      if (request.action === "prepareLocal")
        return {
          ...prepared,
          appRoot: "workshop-island",
          sourceRevision,
          change: { adds: ["use the internet"], drops: [] },
          local: true,
        };
      if (request.action === "approve") return { ...published, local: true };
      return answer(request);
    });
    vi.stubGlobal("dohcDesktop", api);
    try {
      render(<OwnerAppPublication workspaceId="ws-island" appRoot="workshop-island" />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Review app" }));
      expect(await screen.findByRole("button", { name: "Remove approval" })).toBeTruthy();
      expect(screen.queryByTestId("staged-app-review-card")).toBeNull();
      await waitFor(() =>
        expect(
          requests
            .filter((request) => request.action === "stage" || request.action === "prepareLocal")
            .map((request) => request.action),
        ).toEqual(prepares),
      );
      if (approves) {
        const approve = screen.getByTestId("app-publication-approve") as HTMLButtonElement;
        await waitFor(() => expect(approve.disabled).toBe(false));
        expect(approve.textContent).toBe("Approve changes");
        await user.click(approve);
        await waitFor(() =>
          expect(requests.filter((request) => request.action === "approve")).toHaveLength(1),
        );
        expect(screen.queryByRole("alert")).toBeNull();
      }
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.publishOwnerApp.mockImplementation(answer);
    }
  },
);

it("shows declared external calls on a staged review card and waits for verified run host before allowing approval", async () => {
  let resolveStatus!: (value: { workspaceSynced: boolean }) => void;
  let rejectStatus!: (error: Error) => void;
  let call = 0;
  const cloudStatus = vi.fn(
    () =>
      new Promise<{ workspaceSynced: boolean }>((resolve, reject) => {
        call += 1;
        resolveStatus = resolve;
        rejectStatus = reject;
      }),
  );
  vi.stubGlobal("dohcDesktop", { ...api, cloudStatus });
  api.publishOwnerApp.mockImplementation(async (request) => {
    if (request.action === "checkLocal")
      return {
        kind: "localChecked" as const,
        appRoot: "trip",
        review: "unapproved" as const,
        approval: null,
        ended: [],
        staged: {
          stageId: "11111111-1111-4111-8111-111111111111",
          appRoot: "trip",
          reviewDigest: "a".repeat(64),
          createdAtMs: 1,
          sourceRevision: "b".repeat(64),
          sourcePaths: ["trip/index.tsx"],
          likelySecrets: [],
          collections: [],
          capabilities: [],
          external: [
            {
              name: "fetchRate",
              method: "GET" as const,
              host: "api.example.com",
              path: "/v1/rates",
              query: {},
              headers: {},
              body: null,
              params: {},
              secret: { name: "FX_API_KEY", header: "Authorization", prefix: "Bearer " },
              response: { maxBytes: 65536 },
              access: "owner" as const,
            },
          ],
          externalNetwork: true as const,
        },
      };
    return answer(request);
  });
  try {
    render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review app" }));
    const card = await screen.findByTestId("staged-app-review-card");
    const approve = screen.getByTestId("staged-app-approve") as HTMLButtonElement;
    expect(card.textContent).toContain("api.example.com");
    expect(card.textContent).toContain("FX_API_KEY");
    // While cloudStatus is pending, never misrepresent "This computer" or allow approving external calls.
    expect(card.textContent).toContain("Checking where this workspace runs…");
    expect(card.textContent).not.toContain("This computer");
    expect(approve.disabled).toBe(true);

    // A failed cloudStatus check surfaces explicitly with Retry and keeps approval disabled.
    rejectStatus(new Error("offline"));
    await waitFor(() =>
      expect(card.textContent).toContain("Could not check where this workspace runs"),
    );
    expect(approve.disabled).toBe(true);

    // Retrying and resolving as synced reveals "Your dohc server" and enables approval.
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(call).toBeGreaterThanOrEqual(2);
    resolveStatus({ workspaceSynced: true });
    await waitFor(() => expect(card.textContent).toContain("Your dohc server"));
    expect(approve.disabled).toBe(false);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    api.publishOwnerApp.mockImplementation(answer);
  }
});

describe("appLinkUrl and Copy app link", () => {
  const pubId = "c".repeat(64);
  const otherPubId = "d".repeat(64);

  it("offers Copy app link only for verified active publications whose link URL is known", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    api.listRelayShareLinks.mockResolvedValue({
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [],
      links: [
        {
          url: "https://share.example/s/secret#frag",
          shareId: "share-1",
          grantId: "grant-11111111",
          generation: 1,
          status: "active",
          createdAtMs: 1,
          revokedAtMs: null,
          lastUsedAtMs: null,
          urlIssuedAtMs: 1,
          dependents: [],
          selector: { paths: ["trip"], versionId: null },
          access: "view",
        },
        {
          url: null,
          shareId: "share-2",
          grantId: "grant-22222222",
          generation: 1,
          status: "active",
          createdAtMs: 1,
          revokedAtMs: null,
          lastUsedAtMs: null,
          urlIssuedAtMs: null,
          dependents: [],
          selector: { paths: ["trip"], versionId: null },
          access: "view",
        },
      ],
    });
    api.publishOwnerApp.mockImplementation(async (request) => {
      if (request.action === "list")
        return {
          kind: "listed",
          publications: [
            {
              publicationId: pubId,
              authorityRevision: 1,
              shareId: "share-1",
              grantId: "grant-11111111",
              active: true,
              linkCurrent: true,
              manifestUnavailable: false,
              appRoot: "trip",
              sourceRevision: "b".repeat(64),
              collectionCapability: null,
              audience: "link" as const,
              datasetCapabilities: [],
            },
            {
              publicationId: otherPubId,
              authorityRevision: 1,
              shareId: "share-1",
              grantId: "grant-11111111",
              active: true,
              linkCurrent: true,
              manifestUnavailable: true,
              collectionCapability: null,
              audience: "link" as const,
              datasetCapabilities: [],
            },
          ],
          nextCursor: null,
        };
      return answer(request);
    });
    vi.stubGlobal("dohcDesktop", api);
    api.publishOwnerApp.mockClear();
    try {
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      // userEvent.setup() installs its own clipboard, so this one goes in after opening.
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      const copyButtons = await screen.findAllByRole("button", { name: "Copy app link" });
      expect(copyButtons).toHaveLength(1);
      await user.click(copyButtons[0]!);
      expect(writeText).toHaveBeenCalledWith(`https://share.example/s/secret?app=${pubId}#frag`);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.publishOwnerApp.mockImplementation(answer);
      api.listRelayShareLinks.mockReset();
    }
  });

  it("shows readable link labels without raw grant ids and never auto-selects edit links", async () => {
    vi.stubGlobal("dohcDesktop", api);
    api.listRelayShareLinks.mockResolvedValue({
      supportedLinkAccess: ["view", "comment", "edit"],
      independentGrants: [],
      links: [
        {
          ...row,
          grantId: "abcdef01-edit",
          access: "edit",
          selector: { paths: ["trip"], versionId: null },
        },
        {
          ...row,
          grantId: "11112222-view-1",
          access: "view",
          selector: { paths: ["trip"], versionId: null },
        },
        {
          ...row,
          grantId: "33334444-view-2",
          access: "view",
          selector: { paths: ["trip"], versionId: null },
        },
      ],
    });
    try {
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      const select = (await screen.findByLabelText("Publication share link")) as HTMLSelectElement;
      const labels = [...select.options].map((option) => option.textContent);
      expect(labels).toEqual(["Edit link to trip", "View link to trip", "View link to trip (2)"]);
      expect(labels.join(" ")).not.toMatch(/abcdef01|11112222|33334444/);
      expect(select.value).toBe("11112222-view-1");
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.listRelayShareLinks.mockReset();
    }
  });

  it("opens directly to Publish rows in publishOnly mode without local review clutter", async () => {
    vi.stubGlobal("dohcDesktop", api);
    api.publishOwnerApp.mockClear();
    const pendingLocal = deferred<OwnerAppPublicationResult>();
    api.publishOwnerApp.mockImplementation(async (request) => {
      if (request.action === "checkLocal") return pendingLocal.promise;
      if (request.action === "list") return { kind: "listed", publications: [], nextCursor: null };
      return answer(request);
    });
    try {
      render(
        <OwnerAppReviewDialog
          workspaceId="ws-trip"
          appRoot="trip"
          title="Trip"
          publishOnly
          visible
          onClose={() => undefined}
          onReopen={() => undefined}
        />,
      );
      const linkRow = await screen.findByTestId("app-publish-link");
      expect(linkRow).toBeTruthy();
      expect(screen.queryByTestId("app-review-state")).toBeNull();
      expect(screen.queryByTestId("app-publication-approve")).toBeNull();
      expect(api.publishOwnerApp.mock.calls.some(([r]) => r.action === "prepareLocal")).toBe(false);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.publishOwnerApp.mockImplementation(answer);
    }
  });

  it("distinguishes offline errors from app-publishing-disabled in publishOnly mode", async () => {
    vi.stubGlobal("dohcDesktop", api);
    api.publishOwnerApp.mockImplementation(async (request) => {
      if (request.action === "list") throw new Error("network down");
      return answer(request);
    });
    api.getSyncStatus.mockResolvedValue({
      workspaceId: "ws-trip",
      state: "sync-failed",
      syncFailure: { cause: "server-unreachable", retryable: true, detail: "offline" },
      pendingChangeCount: 0,
      conflictCount: 0,
      lastSyncedAtMs: null,
    } as never);
    try {
      render(
        <OwnerAppReviewDialog
          workspaceId="ws-trip"
          appRoot="trip"
          title="Trip"
          publishOnly
          visible
          onClose={() => undefined}
          onReopen={() => undefined}
        />,
      );
      expect(await screen.findByTestId("app-links-offline")).toBeTruthy();
      expect(screen.queryByText(/does not have app publishing enabled/i)).toBeNull();
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.publishOwnerApp.mockImplementation(answer);
      api.getSyncStatus.mockReset();
    }
  });

  it("offers no Prepare when link loading fails, and resets selection when link access changes", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("dohcDesktop", api);
    const listeners = new Set<(event: { workspaceId: string }) => void>();
    api.onLocalAppsChanged.mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    api.listRelayShareLinks.mockRejectedValueOnce(new Error("links failed"));
    try {
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      const select = (await screen.findByLabelText("Publication share link")) as HTMLSelectElement;
      expect(select.value).toBe("");
      expect(
        (screen.getByRole("button", { name: "Prepare app" }) as HTMLButtonElement).disabled,
      ).toBe(true);

      api.listRelayShareLinks.mockResolvedValueOnce({
        supportedLinkAccess: ["view", "comment", "edit"],
        independentGrants: [],
        links: [
          {
            ...row,
            grantId: "g-same",
            access: "view",
            selector: { paths: ["trip"], versionId: null },
          },
        ],
      });
      await user.click(screen.getByRole("button", { name: "Reload links" }));
      await waitFor(() => expect(select.value).toBe("g-same"));

      api.listRelayShareLinks.mockResolvedValueOnce({
        supportedLinkAccess: ["view", "comment", "edit"],
        independentGrants: [],
        links: [
          {
            ...row,
            grantId: "g-same",
            access: "edit",
            selector: { paths: ["trip"], versionId: null },
          },
        ],
      });
      await act(async () => {
        for (const listener of listeners) listener({ workspaceId: "ws-trip" });
      });
      await waitFor(() => expect(select.value).toBe(""));
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.listRelayShareLinks.mockReset();
    }
  });

  it("updates prepared grant target on reactivation after going back from another link", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("dohcDesktop", api);
    const listeners = new Set<(event: { workspaceId: string }) => void>();
    api.onLocalAppsChanged.mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    api.listRelayShareLinks.mockResolvedValue({
      supportedLinkAccess: ["view", "comment", "edit"],
      independentGrants: [],
      links: [
        {
          ...row,
          grantId: "g-folder",
          access: "view",
          selector: { paths: ["trip"], versionId: null },
        },
        {
          ...row,
          grantId: "g-whole",
          access: "view",
          selector: { paths: [], versionId: null },
        },
      ],
    });
    api.publishOwnerApp.mockImplementation(async (request) => {
      if (request.action === "list")
        return {
          kind: "listed",
          publications: [
            {
              publicationId: "7".repeat(64),
              authorityRevision: 1,
              shareId: row.shareId,
              grantId: "g-whole",
              audience: "link",
              appRoot: "trip",
              sourceRevision: prepared.sourceRevision,
              active: false,
              linkCurrent: true,
              manifestUnavailable: false,
              collectionCapability: null,
              datasetCapabilities: [],
            },
          ],
          nextCursor: null,
        };
      if (request.action === "reviewReactivation") return prepared;
      return answer(request);
    });
    try {
      render(<OwnerAppPublication workspaceId="ws-trip" appRoot="trip" />);
      await open();
      const select = (await screen.findByLabelText("Publication share link")) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe("g-folder"));
      await user.click(screen.getByRole("button", { name: "Prepare app" }));
      await screen.findByText("View link to trip");
      await user.click(screen.getByRole("button", { name: "Back" }));
      await user.click(await screen.findByRole("button", { name: "Review and republish" }));
      expect(await screen.findByText("Whole workspace view link")).toBeTruthy();
      expect(screen.queryByText("View link to trip")).toBeNull();
      expect((screen.getByTestId("app-publication-approve") as HTMLButtonElement).disabled).toBe(
        false,
      );

      api.listRelayShareLinks.mockResolvedValueOnce({
        supportedLinkAccess: ["view", "comment", "edit"],
        independentGrants: [],
        links: [
          {
            ...row,
            grantId: "g-folder",
            access: "view",
            selector: { paths: ["trip"], versionId: null },
          },
          {
            ...row,
            grantId: "g-whole",
            access: "edit",
            selector: { paths: [], versionId: null },
          },
        ],
      });
      await act(async () => {
        for (const listener of listeners) listener({ workspaceId: "ws-trip" });
      });
      expect(await screen.findByText(/access changed to edit/i)).toBeTruthy();
      expect((screen.getByTestId("app-publication-approve") as HTMLButtonElement).disabled).toBe(
        true,
      );
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      api.publishOwnerApp.mockImplementation(answer);
      api.listRelayShareLinks.mockReset();
    }
  });
});
