// @vitest-environment jsdom
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchesFileListingScope } from "@dohc/workspace-contracts/workspace-paths";
import { bridge } from "../renderer/bridge";
import { advanceReopenKey } from "../renderer/documentVersionKey";
import { ChatMarkdown } from "../renderer/workbench/ChatMarkdown";
import { createWorkReferenceLinks, WorkReferences } from "../renderer/workbench/workReferences";
import { WorkspaceSessionProvider } from "../renderer/workspace/workspaceSession";
import { deferred } from "../testing/deferred";
import { createOwnedSiteCatalog } from "../workspaces/ownedSiteCatalog";
import { createOwnedWorkspaceReadPort } from "../workspaces/ownedWorkspaceReadPort";
import { createTestScratch } from "../workspaces/testTemp";
import { readWorkspaceText } from "../workspaces/workspaceAssets";
import {
  workLinkOperations,
  workspaceVersionOperations,
  type WorkspacePathListing,
} from "./bridgeContract";
import { registerOperations } from "./operationTable";
import { createSitesIpcHandlers } from "./sitesIpc";
import { createDescribeWorkReferencesHandler } from "./workLinksIpc";
import { workspaceFileOperations } from "./workspaceFileOperations";
import { createWorkspaceFilesIpc } from "./workspaceFilesIpc";
import { createWorkspaceVersionActions } from "./workspaceVersionActions";
import { workspaceVersionHandlers } from "./workspaceVersionsIpc";

vi.mock("../renderer/bridge", () => ({ bridge: vi.fn() }));

let root: string;

beforeEach(async () => {
  root = await createTestScratch("dohc-workref-version-switch-");
});

afterEach(async () => {
  cleanup();
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

const FILE_REF = "F".repeat(43);
const APP_REF = "A".repeat(43);
const WORKSPACE_ID = "ws-version-race";

async function createRealHostHarness() {
  await mkdir(join(root, "plans"), { recursive: true });
  await mkdir(join(root, "Workouts"), { recursive: true });
  await writeFile(
    join(root, "plans", "trip.md"),
    "---\ntitle: Version A Plan\n---\n\nVersion A secret notes.\n",
  );
  await writeFile(
    join(root, "Workouts", "index.html"),
    "<!doctype html><title>Version A Tracker</title><main>A</main>",
  );

  let activeVersionId = "ver-a";
  let versionQueue = Promise.resolve();
  const withVersionLock = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = versionQueue.then(work, work);
    versionQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const listing: WorkspacePathListing = {
    files: [
      { path: "plans/trip.md", kind: "file" },
      { path: "Workouts/index.html", kind: "file" },
    ],
    folders: ["plans", "Workouts"],
  };
  const reads = createOwnedWorkspaceReadPort({
    hasShareState: false,
    searchSources: [],
    repairProjection: async () => new Set<string>(),
    listFiles: async (scope) => ({
      ...listing,
      files: listing.files.filter((file) => matchesFileListingScope(file.path, scope)),
    }),
    lookupFiles: async (paths) => ({
      ...listing,
      files: listing.files.filter((file) => paths.includes(file.path)),
    }),
  });
  const catalog = createOwnedSiteCatalog({ reads: () => reads });

  const workspace = {
    workspaceId: WORKSPACE_ID,
    name: "Version test",
    rootPath: root,
    kind: "personal" as const,
    mode: "local-first" as const,
    createdAtMs: 1,
    attachmentId: Symbol("ws"),
  };
  type TestEvent = { sender: { id: number } };
  const trustedEvent: TestEvent = { sender: { id: 1 } };
  const handlers = new Map<string, (event: TestEvent, payload: unknown) => Promise<unknown>>();
  const boundary = {
    handle: (
      channel: string,
      handler: (event: TestEvent, payload: unknown) => Promise<unknown>,
    ) => {
      handlers.set(channel, handler);
    },
    assertTrustedSender: () => undefined,
    withActiveWorkspace: async <T,>(
      _event: TestEvent,
      workspaceId: string,
      inactiveMessage: string,
      work: (operation: {
        workspace: typeof workspace;
        session: { generation: number };
        signal: AbortSignal;
        assertCurrent(): void;
      }) => Promise<T>,
    ) => {
      if (workspaceId !== WORKSPACE_ID) throw new Error(inactiveMessage);
      return await work({
        workspace,
        session: { generation: 1 },
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
      });
    },
  };

  registerOperations(
    boundary,
    { describeWorkReferences: workLinkOperations.describeWorkReferences },
    {
      describeWorkReferences: createDescribeWorkReferencesHandler({
        withEngineAdapter: async (_ws, work) =>
          await work({
            getActiveVersion: async () => ({ id: activeVersionId }) as never,
            resolveWorkReference: async ({ reference }) => {
              if (reference === FILE_REF) {
                return {
                  status: "found",
                  reference,
                  state: "live",
                  createdAtMs: 1,
                  registration: "registered",
                  path: "plans/trip.md",
                  target: { kind: "file", versionId: "ver-a", objectId: "obj-file" },
                } as never;
              }
              if (reference === APP_REF) {
                return {
                  status: "found",
                  reference,
                  state: "live",
                  createdAtMs: 1,
                  registration: "registered",
                  path: "Workouts/index.html",
                  target: { kind: "app", versionId: "ver-a", objectId: "obj-app" },
                } as never;
              }
              return { status: "unknown" };
            },
            captureSourceMetadata: async () => ({ sources: [] }) as never,
            hydrateCapturedSources: async () => ({ sources: [] }) as never,
            listTextFileMetadata: async () => ({ files: [], nextAfterPath: null }) as never,
            workspace: workspace as never,
          }),
      }),
    },
  );

  const filesIpc = createWorkspaceFilesIpc({
    app: { isPackaged: false },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    shell: { openPath: async () => "" },
    markedCopies: {} as never,
    withRendererWorkspaceOperation: async (_sender, _wsId, _msg, work) =>
      await work({
        workspace,
        session: { generation: 1 },
        assertCurrent: () => undefined,
      }),
    exactRendererWorkspaceReferences: {} as never,
    workspaceFileListings: { list: async () => listing } as never,
    workspaceFileMutations: {} as never,
    listOwnedWorkspaceFilesFor: async () => listing,
    lookupOwnedWorkspaceFilesFor: async () => listing,
    readOwnedWorkspaceTextFor: (ws, relativePath) => readWorkspaceText(ws.rootPath, relativePath),
    assertWritableWorkspace: () => undefined,
    shareViewFiles: {} as never,
    listWorkspaces: () => [workspace],
    ensureOwnedProjectionCurrent: async () => undefined,
    renderHtmlToPdf: async () => new Uint8Array(),
    notifyRenderer: () => undefined,
    withVersionLock: (_ws, work) => withVersionLock(() => work(activeVersionId)),
  });
  registerOperations(
    boundary,
    { readWorkspaceText: workspaceFileOperations.readWorkspaceText },
    { readWorkspaceText: filesIpc.readWorkspaceText },
  );

  const sitesIpc = createSitesIpcHandlers<TestEvent, { id: number }, typeof workspace>({
    authority: {
      requireTrustedSender: (event) => event.sender,
      withActiveWorkspace: (_sender, wsId, _subject, work) => {
        if (wsId !== WORKSPACE_ID) throw new Error("inactive workspace");
        return work(workspace);
      },
    },
    catalog,
    withVersionLock: (_ws, work) => withVersionLock(() => work(activeVersionId)),
  });

  const requireVersionCapture = async () => ({
    capture: {
      switchVersion: async (nextVersionId: string) =>
        await withVersionLock(async () => {
          activeVersionId = nextVersionId;
          await writeFile(
            join(root, "plans", "trip.md"),
            "---\ntitle: Version B Plan\n---\n\nVersion B confidential notes.\n",
          );
          await writeFile(
            join(root, "Workouts", "index.html"),
            "<!doctype html><title>Version B Tracker</title><main>B</main>",
          );
          return { activeVersionId: nextVersionId, changedFileCount: 2 };
        }),
    } as never,
  });
  registerOperations(
    boundary,
    workspaceVersionOperations,
    workspaceVersionHandlers({
      requireEngineCapture: requireVersionCapture,
      notifyRenderer: () => undefined,
      listDiskFiles: async () => ["plans/trip.md", "Workouts/index.html"],
      localPerson: async () => ({ kind: "human", humanId: "local-person" }),
      neverShared: async () => false,
      authorNames: () => ({
        person: () => "User",
        agent: () => "Agent",
        automation: () => ({ name: "Auto" }),
        named: () => "User",
        presentations: () => [],
      }),
      activity: { queueCloudSync: () => undefined },
      versions: createWorkspaceVersionActions({
        requireEngineCapture: requireVersionCapture,
        versionRound: (_workspaceId, change) => change(),
        notifyRenderer: () => undefined,
        refreshPendingShare: () => undefined,
        queueCloudSync: () => undefined,
        noticesChanged: () => undefined,
      }),
    }),
  );

  const invokeChannel = (channel: string, payload: unknown) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing handler for ${channel}`);
    return handler(trustedEvent, payload);
  };

  return {
    describeWorkReferences: (payload: unknown) =>
      invokeChannel(workLinkOperations.describeWorkReferences.channel, payload),
    readWorkspaceText: (payload: unknown) =>
      invokeChannel(workspaceFileOperations.readWorkspaceText.channel, payload),
    getSitePackage: (payload: unknown) => sitesIpc.getSitePackage(trustedEvent, payload),
    switchWorkspaceVersion: (versionId: string) =>
      invokeChannel(workspaceVersionOperations.switchWorkspaceVersion.channel, {
        workspaceId: WORKSPACE_ID,
        versionId,
      }),
  };
}

describe("real-host IPC version switch during WorkRef peek", () => {
  it("refuses stale-version file and app reads when switchWorkspaceVersion runs between describe and content read with renderer epoch held back", async () => {
    const host = await createRealHostHarness();
    const beforeFileRead = deferred<void>();
    const fileReadReached = deferred<void>();
    const beforeAppRead = deferred<void>();
    const appReadReached = deferred<void>();

    vi.mocked(bridge).mockReturnValue({
      describeWorkReferences: (payload: unknown) => host.describeWorkReferences(payload),
      readWorkspaceText: async (payload: unknown) => {
        fileReadReached.resolve();
        await beforeFileRead.promise;
        return await host.readWorkspaceText(payload);
      },
      getSitePackage: async (payload: unknown) => {
        appReadReached.resolve();
        await beforeAppRead.promise;
        return await host.getSitePackage(payload);
      },
    } as unknown as ReturnType<typeof bridge>);

    const links = createWorkReferenceLinks(
      WORKSPACE_ID,
      { open: vi.fn(), failed: vi.fn() },
      (references) =>
        host.describeWorkReferences({ workspaceId: WORKSPACE_ID, references }) as Promise<never>,
    );
    const view = render(
      <WorkspaceSessionProvider workspaceId={WORKSPACE_ID}>
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`See @[work:${FILE_REF}] and @[work:${APP_REF}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );

    const fileChip = await waitFor(() => view.getByRole("button", { name: "Open trip.md" }));
    await waitFor(() => view.getByRole("button", { name: "Open Workouts" }));

    // Start peeking the file while active version is ver-a; pause right before readWorkspaceText hits IPC.
    fireEvent.focus(fileChip);
    await fileReadReached.promise;

    // Switch workspace version over real IPC WITHOUT advancing renderer versionEpoch.
    await host.switchWorkspaceVersion("ver-b");
    beforeFileRead.resolve();

    const fileCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(fileCard.textContent).toContain("Unavailable"));
    expect(fileCard.textContent).not.toContain("Version A");
    expect(fileCard.textContent).not.toContain("Version B");

    // Verify app peek also refuses stale version reads under withVersionLock when describe ran in ver-a.
    fireEvent.blur(fileChip);
    const staleAppLinks = createWorkReferenceLinks(
      WORKSPACE_ID,
      { open: vi.fn(), failed: vi.fn() },
      async () => [
        {
          reference: APP_REF,
          kind: "app",
          label: "Workouts",
          open: { to: "app", path: "Workouts" },
          versionId: "ver-a",
        },
      ],
    );
    view.rerender(
      <WorkspaceSessionProvider workspaceId={WORKSPACE_ID}>
        <WorkReferences.Provider value={staleAppLinks}>
          <ChatMarkdown
            body={`See @[work:${FILE_REF}] and @[work:${APP_REF}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const staleAppChip = await waitFor(() => view.getByRole("button", { name: "Open Workouts" }));
    fireEvent.focus(staleAppChip);
    await appReadReached.promise;
    beforeAppRead.resolve();

    const appCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(appCard.textContent).toContain("Unavailable"));
    expect(appCard.textContent).not.toContain("Version A Tracker");
    expect(appCard.textContent).not.toContain("Version B Tracker");
  });

  it("drops an in-flight readWorkspaceText reply when switchWorkspaceVersion and reopen key advance mid-flight", async () => {
    const host = await createRealHostHarness();
    const releaseInFlight = deferred<void>();
    const readStarted = deferred<void>();

    vi.mocked(bridge).mockReturnValue({
      describeWorkReferences: (payload: unknown) => host.describeWorkReferences(payload),
      readWorkspaceText: async (payload: unknown) => {
        const result = await host.readWorkspaceText(payload);
        readStarted.resolve();
        await releaseInFlight.promise;
        return result;
      },
    } as unknown as ReturnType<typeof bridge>);

    const links = createWorkReferenceLinks(
      WORKSPACE_ID,
      { open: vi.fn(), failed: vi.fn() },
      (references) =>
        host.describeWorkReferences({ workspaceId: WORKSPACE_ID, references }) as Promise<never>,
    );
    const view = render(
      <WorkspaceSessionProvider workspaceId={WORKSPACE_ID}>
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`See @[work:${FILE_REF}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );

    const fileChip = await waitFor(() => view.getByRole("button", { name: "Open trip.md" }));
    fireEvent.focus(fileChip);
    await readStarted.promise;

    await host.switchWorkspaceVersion("ver-b");
    act(() => {
      advanceReopenKey(WORKSPACE_ID);
    });
    releaseInFlight.resolve();

    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Unavailable"));
    expect(card.textContent).not.toContain("Version A");
    expect(card.textContent).not.toContain("Version B");
  });
});
