// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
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
  accountMatches: true,
  serverUrl: account.serverUrl,
  phase: "live" as const,
  deploymentId,
};
it.each(["on", "paused"] as const)(
  "skips intake on mount, session refresh and scheduled retries with sync %s",
  async (sync) => {
    vi.useFakeTimers();
    const publishIntake = vi.fn(async () => ({ account, items: [scoped] }));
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
        initialProps: sync,
        wrapper: ({ children }) => (
          <WorkspaceSessionProvider workspaceId="home">{children}</WorkspaceSessionProvider>
        ),
      },
    );
    await refresh();
    expect(publishIntake).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
    await act(async () => rerender(undefined));
    expect(publishIntake).toHaveBeenCalledWith({ workspaceId: "home", action: "receive" });
    await refresh();
    expect(publishIntake).toHaveBeenCalledTimes(2);
    rerender(sync);
    await refresh();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(publishIntake).toHaveBeenCalledTimes(2);
    expect(result.current).toBeNull();
  },
);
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
    expect(await screen.findByLabelText("Server address")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect to dohc Drive" })).toBeTruthy();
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
    if (input.action === "end") throw Error("Server disconnected");
    return { account, items: [scoped] };
  });
  fireEvent.click(await screen.findByText(form.appRoot));
  fireEvent.click(screen.getByRole("button", { name: "End link" }));
  expect(publishIntake).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Confirm end" }));
  expect(await screen.findByText("Server disconnected")).toBeTruthy();
  expect(screen.getByRole("button", { name: "End link" })).toBeTruthy();
  expect(screen.queryByText(/Link ended\./)).toBeNull();
  expect(publishIntake).toHaveBeenCalledWith({ action: "end", deploymentId, workspaceId: "home" });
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
