// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { IntakeRequest, IntakeResult, WorkspaceSummary } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useCallback, useRef, useState } from "react";
import {
  CanvasPublish,
  CanvasSyncedPublishedApps,
  IntakeDeliveryMonitor,
  useIntakeDelivery,
} from "./CanvasPublish";
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const account = { email: "owner@example.test", serverUrl: "https://forms.example.test" };
const form = {
  appRoot: "requests-form",
  listName: "Requests",
  files: ["app/frontend.js"],
  action: "Create record",
  fields: [{ name: "Name", fieldId: "f", required: true }],
};
const deploymentId = "ff392bf1-8a03-46d5-a37f-c85c673ddf45";
const scoped = {
  ...form,
  digest: "d".repeat(64),
  accountMatches: true,
  serverUrl: account.serverUrl,
  phase: "live" as const,
  deploymentId,
};
it("skips intake completely with sync paused, checks once without polling on synced homes with no pre-sync links, and polls when pre-sync links exist", async () => {
  vi.useFakeTimers();
  let items: IntakeResult["items"] = [];
  const publishIntake = vi.fn(async () => ({ account, items }));
  const listeners = new Set<(event: { phase: string }) => void>();
  vi.stubGlobal("dohcDesktop", {
    publishIntake,
    onCloudSessionChanged(listener: (event: { phase: string }) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const refresh = () =>
    act(async () => {
      for (const listener of listeners) listener({ phase: "ready" });
    });
  const { result, rerender } = renderHook(
    (state: WorkspaceSummary["sync"]) => useIntakeDelivery({ workspaceId: "home", sync: state }),
    {
      initialProps: "paused" as WorkspaceSummary["sync"],
      wrapper: ({ children }) => (
        <WorkspaceSessionProvider workspaceId="home">{children}</WorkspaceSessionProvider>
      ),
    },
  );
  await refresh();
  expect(publishIntake).not.toHaveBeenCalled();
  expect(result.current).toBeNull();

  // Synced home with zero pre-sync links checks once and schedules zero background polls.
  await act(async () => rerender("on"));
  expect(publishIntake).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  await refresh();
  expect(publishIntake).toHaveBeenCalledTimes(1);

  // Synced home WITH pre-sync links polls until drained.
  items = [scoped];
  await act(async () => rerender(undefined));
  expect(publishIntake).toHaveBeenCalledTimes(2);
  await act(async () => rerender("on"));
  expect(publishIntake).toHaveBeenCalledTimes(3);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(publishIntake).toHaveBeenCalledTimes(4);

  // Pausing sync stops all polling immediately.
  rerender("paused");
  await refresh();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(publishIntake).toHaveBeenCalledTimes(4);
  expect(result.current).toBeNull();
});
function setup(handler: (input: IntakeRequest) => Promise<IntakeResult>, root?: string) {
  const publishIntake = vi.fn(handler);
  vi.stubGlobal("dohcDesktop", {
    publishIntake,
    onCloudSessionChanged: () => () => {},
    cloudStatus: async () => ({ connected: false }),
    getUpdateState: async () => ({ status: "idle", message: "Up to date" }),
    onUpdateState: () => () => {},
  });
  const page = (workspaceId: string) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasPublish workspaceId={workspaceId} appRoot={root} receive={async () => {}} />
    </WorkspaceSessionProvider>
  );
  return { ...render(page("home")), page, publishIntake };
}
it.each([false, true])(
  "offers both sign-in paths while signed out, draining=%s",
  async (draining) => {
    setup(
      async () => ({
        account: null,
        items: draining ? [{ ...scoped, phase: "draining", accountMatches: false }] : [],
      }),
      form.appRoot,
    );
    expect(await screen.findByRole("button", { name: "Sign in to dohc Drive" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use your own server" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Publish app" })).toBeNull();
  },
);
it("reviews locally and sends only the confirmed digest", async () => {
  const digest = "a".repeat(64);
  const { publishIntake } = setup(
    async (input) => ({
      account,
      items: [],
      ...(input.action === "review" ? { review: { ...form, digest } } : {}),
    }),
    form.appRoot,
  );
  const button = await screen.findByRole("button", { name: "Publish app" });
  expect(screen.getByText("Requests")).toBeTruthy();
  expect(screen.getByText("Name")).toBeTruthy();
  expect(publishIntake.mock.calls.map(([input]) => input.action)).toEqual(["list", "review"]);
  fireEvent.click(button);
  expect(publishIntake).toHaveBeenCalledWith({ action: "publish", workspaceId: "home", digest });
});
it("keeps End link reachable after removing an app and does not report an unconfirmed end", async () => {
  const { publishIntake } = setup(async (input) => {
    if (input.action === "review") throw Error("Choose a form in your own Library.");
    if (input.action === "end") throw Error("Server disconnected");
    return { account, items: [scoped] };
  });
  fireEvent.click(await screen.findByText(form.appRoot));
  fireEvent.click(screen.getByRole("button", { name: "End link" }));
  expect(publishIntake.mock.calls.map(([input]) => input.action)).toEqual(["list", "review"]);
  fireEvent.click(screen.getByRole("button", { name: "Confirm end" }));
  expect(await screen.findByText("Server disconnected")).toBeTruthy();
  expect(screen.getByRole("button", { name: "End link" })).toBeTruthy();
  expect(screen.queryByText(/Link ended\./)).toBeNull();
  expect(publishIntake).toHaveBeenCalledWith({ action: "end", deploymentId, workspaceId: "home" });
});

it("shows updated draft fields and Update published app when a live form has changes", async () => {
  const updatedDigest = "e".repeat(64);
  const updatedForm = {
    ...form,
    fields: [
      { name: "Name", fieldId: "f", required: true, type: "text" as const },
      { name: "Quantity", fieldId: "q", required: false, type: "number" as const },
    ],
  };
  const { publishIntake } = setup(
    async (input) => ({
      account,
      items: [scoped],
      ...(input.action === "review" ? { review: { ...updatedForm, digest: updatedDigest } } : {}),
    }),
    form.appRoot,
  );
  const updateButton = await screen.findByRole("button", { name: "Update published app" });
  expect(screen.getByText(/Draft access/)).toBeTruthy();
  expect(screen.getByText("Quantity")).toBeTruthy();
  expect(screen.getByText("Number")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy app link" })).toBeTruthy();
  fireEvent.click(updateButton);
  expect(publishIntake).toHaveBeenCalledWith({
    action: "publish",
    workspaceId: "home",
    digest: updatedDigest,
  });
});

it("leaves a pending confirmation behind when switching forms in Published apps", async () => {
  const other = { ...scoped, appRoot: "orders-form", deploymentId: "other" };
  const { publishIntake } = setup(async () => ({ account, items: [scoped, other] }));
  fireEvent.click(await screen.findByText(form.appRoot));
  fireEvent.click(await screen.findByRole("button", { name: "End link" }));
  expect(screen.getByRole("button", { name: "Confirm end" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to published apps" }));
  fireEvent.click(await screen.findByText(other.appRoot));
  expect(await screen.findByRole("button", { name: "End link" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Confirm end" })).toBeNull();
  expect(publishIntake.mock.calls.some(([input]) => input.action === "end")).toBe(false);
});

it("shows Sync settings shortcut when a local app needs sync for full capabilities", async () => {
  const onOpenSync = vi.fn();
  const publishIntake = vi.fn(async (input: IntakeRequest) => {
    if (input.action === "review")
      throw Error(
        "A link app can only add records to one list. Remove its other lists, actions, sign-in, outside services and agent access.",
      );
    return { account, items: [] };
  });
  vi.stubGlobal("dohcDesktop", {
    publishIntake,
    onCloudSessionChanged: () => () => {},
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasPublish
        workspaceId="home"
        appRoot={form.appRoot}
        receive={async () => {}}
        onOpenSync={onOpenSync}
      />
    </WorkspaceSessionProvider>,
  );
  const syncBtn = await screen.findByRole("button", { name: "Sync settings" });
  fireEvent.click(syncBtn);
  expect(onOpenSync).toHaveBeenCalledOnce();
});
it("drops an old home's late review and offers no action under another account", async () => {
  const pending = Promise.withResolvers<IntakeResult>();
  const { rerender, page, publishIntake } = setup(async (input) => {
    if (input.workspaceId === "other")
      return { account, items: [{ ...scoped, accountMatches: false }] };
    if (input.action === "review") return pending.promise;
    return { account, items: [] };
  }, form.appRoot);
  vi.stubGlobal("dohcDesktop", {
    ...window.dohcDesktop,
    cloudStatus: async () => ({ connected: true, settled: true, ...account }),
  });
  await screen.findByText(/Checking the draft/);
  rerender(page("other"));
  await screen.findByText(/current account/);
  expect(await screen.findByRole("button", { name: "Disconnect" })).toBeTruthy();
  await act(async () =>
    pending.resolve({ account, items: [], review: { ...form, digest: "a".repeat(64) } }),
  );
  expect(screen.queryByRole("button", { name: /Publish app|Copy app link|End link/ })).toBeNull();
  expect(publishIntake.mock.calls.map(([input]) => input.action)).toEqual([
    "list",
    "review",
    "list",
  ]);
});
it("keeps form delivery polls from re-rendering the desk until the problem state changes", async () => {
  vi.useFakeTimers();
  let problem = false;
  const publishIntake = vi.fn(async () => ({
    account,
    items: [{ ...scoped, ...(problem ? { problem: "Check delivery" } : {}) }],
  }));
  vi.stubGlobal("dohcDesktop", { publishIntake, onCloudSessionChanged: () => () => {} });
  let renders = 0;
  let retry: { current: (() => Promise<void>) | null } = { current: null };
  function Desk() {
    const [warn, setWarn] = useState(false);
    renders++;
    retry = useRef<(() => Promise<void>) | null>(null);
    const onProblem = useCallback((next: boolean) => setWarn(next), []);
    return (
      <>
        <IntakeDeliveryMonitor
          workspace={{ workspaceId: "home", sync: undefined }}
          retryRef={retry}
          onProblem={onProblem}
        />
        {warn && <small>Check delivery</small>}
      </>
    );
  }
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <Desk />
    </WorkspaceSessionProvider>,
  );
  const tick = () => act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
  await tick();
  const before = renders;
  const polls = publishIntake.mock.calls.length;
  await tick();
  await tick();
  expect(publishIntake.mock.calls.length).toBeGreaterThan(polls);
  expect(renders).toBe(before);
  expect(retry.current).toBeTypeOf("function");
  problem = true;
  await tick();
  expect(screen.getByText("Check delivery")).toBeTruthy();
});

it("lists and groups published apps across pages on a synced home", async () => {
  const baseRow = {
    authorityRevision: 1,
    shareId: "s",
    grantId: "g",
    audience: "link" as const,
    active: true,
    linkCurrent: true,
    manifestUnavailable: false as const,
    sourceRevision: "b".repeat(64),
    collectionCapability: null,
    datasetCapabilities: [],
  };
  const cursor = "c".repeat(64);
  const publishOwnerApp = vi.fn(async (input: { action: string; cursor?: string }) => {
    if (input.action === "list" && !input.cursor) {
      return {
        kind: "listed",
        publications: [
          { ...baseRow, publicationId: "1".repeat(64), appRoot: "apps/shop" },
          {
            ...baseRow,
            publicationId: "2".repeat(64),
            appRoot: "apps/shop",
            audience: "workspace",
          },
        ],
        nextCursor: cursor,
      };
    }
    return {
      kind: "listed",
      publications: [
        { ...baseRow, publicationId: "3".repeat(64), appRoot: "apps/form", linkCurrent: false },
        {
          ...baseRow,
          publicationId: "4".repeat(64),
          appRoot: "apps/shop",
          active: false,
          operatorTakedown: { actor: "operator", disabledAtMs: 10, reason: "Test" },
        },
        {
          ...baseRow,
          publicationId: "5".repeat(64),
          appRoot: "apps/old",
          movedToRoot: "apps/moved-revoked",
          active: false,
          linkCurrent: false,
        },
        {
          publicationId: "6".repeat(64),
          authorityRevision: 1,
          shareId: "s",
          grantId: "g",
          audience: "link" as const,
          active: true,
          linkCurrent: true,
          manifestUnavailable: true as const,
          collectionCapability: null,
          datasetCapabilities: [],
        },
      ],
      nextCursor: null,
    };
  });
  vi.stubGlobal("dohcDesktop", {
    publishOwnerApp,
    onCloudSessionChanged: () => () => {},
  });
  const onSelect = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasSyncedPublishedApps workspaceId="home" onSelect={onSelect} />
    </WorkspaceSessionProvider>,
  );
  const shop = await screen.findByRole("button", { name: /apps\/shop/ });
  expect(shop.textContent).toContain("Published (2) · Disabled");
  expect(shop.textContent).toContain("Anyone with the link");
  expect(shop.textContent).toContain("Workspace members");
  const formButton = screen.getByRole("button", { name: /apps\/form/ });
  expect(formButton.textContent).toContain("Link changed");
  expect(screen.queryByRole("button", { name: /apps\/moved-revoked/ })).toBeNull();
  expect(
    screen.getByText(/1 other publication’s source is unavailable on the server/i),
  ).toBeTruthy();
  fireEvent.click(shop);
  expect(onSelect).toHaveBeenCalledWith("apps/shop");
  expect(publishOwnerApp).toHaveBeenCalledWith({ action: "list", workspaceId: "home" });
  expect(publishOwnerApp).toHaveBeenCalledWith({
    action: "list",
    workspaceId: "home",
    cursor,
  });
});

it("offers Review again instead of Update published app after a failed in-place update", async () => {
  const newDigest = "f".repeat(64);
  const publishIntake = vi.fn(async (input: { action: string }) => {
    if (input.action === "list") return { account, items: [scoped] };
    if (input.action === "review")
      return { account, items: [scoped], review: { ...form, digest: newDigest } };
    if (input.action === "publish") throw new Error("Network interrupted.");
    return { account, items: [scoped] };
  });
  vi.stubGlobal("dohcDesktop", { publishIntake, onCloudSessionChanged: () => () => {} });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasPublish workspaceId="home" appRoot={form.appRoot} receive={async () => {}} />
    </WorkspaceSessionProvider>,
  );
  const update = await screen.findByRole("button", { name: "Update published app" });
  fireEvent.click(update);
  expect((await screen.findByRole("alert")).textContent).toMatch(/Network interrupted/);
  expect(screen.queryByRole("button", { name: "Update published app" })).toBeNull();
  const reviewAgain = screen.getByRole("button", { name: "Review again" });
  fireEvent.click(reviewAgain);
  expect(await screen.findByRole("button", { name: "Update published app" })).toBeTruthy();
});

it("keeps pre-sync forms manageable when synced publications fail and retries delivery without publishing", async () => {
  let problem: string | undefined = "fetch failed";
  const receive = vi.fn(async () => {
    problem = undefined;
  });
  const publishIntake = vi.fn(async (input: IntakeRequest) => {
    expect(input.action).toBe("list");
    return { account, items: [{ ...scoped, problem }] };
  });
  const publishOwnerApp = vi.fn(async () => {
    throw Error("Server offline.");
  });
  vi.stubGlobal("dohcDesktop", {
    publishIntake,
    publishOwnerApp,
    onCloudSessionChanged: () => () => {},
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasSyncedPublishedApps workspaceId="home" onSelect={vi.fn()} receive={receive} />
    </WorkspaceSessionProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("Server offline.");
  fireEvent.click(await screen.findByRole("button", { name: /Check delivery/ }));
  expect(await screen.findByText(/Check your connection/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
  await waitFor(() => expect(screen.queryByText(/Delivery paused/)).toBeNull());
  expect(receive).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "End link" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Update published app|Publish app/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to published apps" }));
  expect(await screen.findByRole("button", { name: /requests-form.*Published/ })).toBeTruthy();
});

it("updates the pre-sync list when delivery finishes after going Back", async () => {
  let problem: string | undefined = "Offline.";
  const pending = Promise.withResolvers<void>();
  const receive = async () => {
    await pending.promise;
    problem = undefined;
  };
  vi.stubGlobal("dohcDesktop", {
    publishIntake: async () => ({ account, items: [{ ...scoped, problem }] }),
    publishOwnerApp: async () => ({ kind: "listed", publications: [] }),
    onCloudSessionChanged: () => () => {},
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasSyncedPublishedApps workspaceId="home" onSelect={vi.fn()} receive={receive} />
    </WorkspaceSessionProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /Check delivery/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry delivery" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to published apps" }));
  expect(await screen.findByRole("button", { name: /Check delivery/ })).toBeTruthy();
  await act(async () => pending.resolve());
  expect(await screen.findByRole("button", { name: /requests-form.*Published/ })).toBeTruthy();
});

it("keeps an ended link closed when the last response arrives after resuming sync", async () => {
  let items: IntakeResult["items"] = [{ ...scoped, phase: "draining", problem: "Offline." }];
  const publishIntake = vi.fn(async () => ({ account, items }));
  const receive = vi.fn(async () => {
    items = [];
  });
  vi.stubGlobal("dohcDesktop", { publishIntake, onCloudSessionChanged: () => () => {} });
  const panel = (paused: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasPublish
        workspaceId="home"
        syncedHome
        appRoot={form.appRoot}
        receive={paused ? undefined : receive}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(panel(true));
  expect(await screen.findByText(/Resume sync/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry delivery" })).toBeNull();
  rerender(panel(false));
  fireEvent.click(await screen.findByRole("button", { name: "Retry delivery" }));
  await waitFor(() => expect(screen.queryByText(/Offline/)).toBeNull());
  expect(screen.getByText(/Link ended/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Publish app" })).toBeNull();
});

it("retries the pre-sync inventory without hiding synced apps or repeating their query", async () => {
  const publishIntake = vi
    .fn()
    .mockRejectedValueOnce(Error("Forms unavailable."))
    .mockResolvedValue({ account, items: [scoped] });
  const publishOwnerApp = vi.fn(async () => ({
    kind: "listed",
    publications: [
      {
        appRoot: "catalog",
        publicationId: "p",
        audience: "workspace",
        active: true,
        linkCurrent: true,
      },
    ],
  }));
  vi.stubGlobal("dohcDesktop", {
    publishIntake,
    publishOwnerApp,
    onCloudSessionChanged: () => () => {},
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasSyncedPublishedApps workspaceId="home" onSelect={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  expect(await screen.findByRole("button", { name: /catalog/ })).toBeTruthy();
  expect((await screen.findByRole("alert")).textContent).toContain("Forms unavailable.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("button", { name: /requests-form/ })).toBeTruthy();
  expect(publishOwnerApp).toHaveBeenCalledOnce();
});

it("refreshes pre-sync links on Back and hides Review again on syncedHome failures", async () => {
  let activeItems = [scoped];
  const publishIntake = vi.fn(async (input: { action: string }) => {
    if (input.action === "list") return { account, items: activeItems };
    if (input.action === "end") throw new Error("Couldn't reach server.");
    return { account, items: activeItems };
  });
  const publishOwnerApp = vi.fn(async () => ({
    kind: "listed" as const,
    publications: [],
    nextCursor: null,
  }));
  vi.stubGlobal("dohcDesktop", {
    publishIntake,
    publishOwnerApp,
    onCloudSessionChanged: () => () => {},
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasSyncedPublishedApps workspaceId="home" onSelect={vi.fn()} receive={async () => {}} />
    </WorkspaceSessionProvider>,
  );
  const row = await screen.findByRole("button", { name: new RegExp(form.appRoot) });
  fireEvent.click(row);
  fireEvent.click(await screen.findByRole("button", { name: "End link" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm end" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn't reach server/);
  // Review again must NOT appear on syncedHome!
  expect(screen.queryByRole("button", { name: "Review again" })).toBeNull();
  // Returning to the list refreshes pre-sync items so ended links disappear immediately!
  activeItems = [];
  fireEvent.click(screen.getByRole("button", { name: "Back to published apps" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: new RegExp(form.appRoot) })).toBeNull(),
  );
});

const rawFetchFailed =
  "Error invoking remote method 'desktop:publish-intake': TypeError: fetch failed";

it("words a raw IPC failure on first publish and retries the saved starting draft", async () => {
  const digest = scoped.digest;
  let fails = true;
  let saved = false;
  const { publishIntake } = setup(async (input) => {
    if (input.action === "publish" && fails) {
      saved = true;
      throw new Error(rawFetchFailed);
    }
    return {
      account,
      items: saved ? [{ ...scoped, phase: "starting" }] : [],
      ...(input.action === "review" ? { review: { ...form, digest } } : {}),
    };
  }, form.appRoot);
  fireEvent.click(await screen.findByRole("button", { name: "Publish app" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("Couldn’t publish the app.");
  expect(alert.textContent).not.toMatch(/invoking remote method|TypeError/);
  expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
  const retry = await screen.findByRole("button", { name: "Try again" });
  fails = false;
  publishIntake.mockClear();
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(publishIntake.mock.calls.slice(0, 2).map(([input]) => input)).toEqual([
    { action: "review", workspaceId: "home", appRoot: form.appRoot },
    { action: "publish", workspaceId: "home", digest },
  ]);
});

it("offers only Review again when first publish fails before saving a starting link", async () => {
  setup(async (input) => {
    if (input.action === "publish") throw new Error("Review this app again before publishing.");
    return {
      account,
      items: [],
      ...(input.action === "review" ? { review: { ...form, digest: "a".repeat(64) } } : {}),
    };
  }, form.appRoot);
  fireEvent.click(await screen.findByRole("button", { name: "Publish app" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Review this app again before publishing.",
  );
  expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("stops Try again for review when the draft changed after a failed publish", async () => {
  let digest = scoped.digest;
  let saved = false;
  const { publishIntake } = setup(async (input) => {
    if (input.action === "publish") {
      saved = true;
      throw new Error("Network interrupted.");
    }
    return {
      account,
      items: saved ? [{ ...scoped, phase: "starting" }] : [],
      ...(input.action === "review" ? { review: { ...form, digest } } : {}),
    };
  }, form.appRoot);
  fireEvent.click(await screen.findByRole("button", { name: "Publish app" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Network interrupted.");
  const retry = await screen.findByRole("button", { name: "Try again" });
  digest = "b".repeat(64);
  publishIntake.mockClear();
  fireEvent.click(retry);
  expect(await screen.findByRole("button", { name: "Publish app" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(publishIntake.mock.calls.map(([input]) => input.action)).not.toContain("publish");
  fireEvent.click(screen.getByRole("button", { name: "Publish app" }));
  expect(publishIntake).toHaveBeenLastCalledWith({
    action: "publish",
    workspaceId: "home",
    digest,
  });
});

it("offers no publish Try again after End link fails and keeps raw IPC words out", async () => {
  setup(async (input) => {
    if (input.action === "end") throw new Error(rawFetchFailed);
    return {
      account,
      items: [{ ...scoped, phase: "starting" }],
      ...(input.action === "review" ? { review: { ...form, digest: scoped.digest } } : {}),
    };
  }, form.appRoot);
  fireEvent.click(await screen.findByRole("button", { name: "End link" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm end" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn’t end the link.");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Publish app" })).toBeNull();
  expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
});
