// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import type { IntakeRequest, IntakeResult, WorkspaceSummary } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { Overlay } from "../Overlay";
import { CanvasPublish, CanvasSyncedPublishedApps } from "./CanvasPublish";
import { useIntakeDelivery } from "./intakeDeliveryMonitor";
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
function setup(
  handler: (input: IntakeRequest) => Promise<IntakeResult>,
  root?: string,
  onOpenSync?: () => void,
) {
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
      <CanvasPublish
        workspaceId={workspaceId}
        appRoot={root}
        receive={async () => {}}
        {...(onOpenSync && { onOpenSync })}
      />
    </WorkspaceSessionProvider>
  );
  return { ...render(page("home")), page, publishIntake };
}

it("shows the link audience once per app with a live publication", async () => {
  const live = { appRoot: "Requests", active: true, linkCurrent: true };
  vi.stubGlobal("dohcDesktop", {
    onCloudSessionChanged: () => () => {},
    publishIntake: async () => ({ account, items: [] }),
    publishOwnerApp: async () => ({
      kind: "listed",
      publications: [
        { ...live, publicationId: "first" },
        { ...live, publicationId: "second" },
        { ...live, publicationId: "disabled", appRoot: "Feedback", operatorTakedown: true },
      ],
    }),
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasSyncedPublishedApps workspaceId="home" onSelect={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  const liveApp = within(await screen.findByRole("button", { name: /Requests/ }));
  expect(liveApp.getByText("Published (2)")).toBeTruthy();
  expect(liveApp.getByText("Anyone with the link")).toBeTruthy();
  const disabled = within(screen.getByRole("button", { name: /Feedback/ }));
  expect(disabled.getByText("Disabled")).toBeTruthy();
  expect(disabled.queryByText("Anyone with the link")).toBeNull();
});

it("shows the reason a form check failed without the desktop wrapper", async () => {
  setup(async () => {
    throw new Error(
      "Error invoking remote method 'desktop:publish-intake': Error: Choose a form in your own Library.",
    );
  });
  expect((await screen.findByRole("alert")).textContent).toBe("Choose a form in your own Library.");
});

it("offers Sync settings for a form review refused by the list rules", async () => {
  const openSync = vi.fn();
  const message =
    "This list runs custom rules. Only a list with dohc's own rules can take entries from a link.";
  setup(
    async (input) => {
      if (input.action === "review")
        throw new Error("Error invoking remote method 'desktop:publish-intake': Error: " + message);
      return { account, items: [] };
    },
    form.appRoot,
    openSync,
  );
  expect((await screen.findByRole("alert")).textContent).toBe(message);
  fireEvent.click(screen.getByRole("button", { name: "Sync settings" }));
  expect(openSync).toHaveBeenCalledOnce();
});

it("reviews locally and sends only the confirmed digest", async () => {
  const digest = "a".repeat(64);
  const fields: NonNullable<IntakeResult["review"]>["fields"] = [
    ...form.fields,
    { name: "Note", fieldId: "note", required: false, type: "text" },
    { name: "Team", fieldId: "team", required: true, type: "select" },
    { name: "Topics", fieldId: "topics", required: false, type: "multi-select" },
  ];
  const { publishIntake } = setup(
    async (input) => ({
      account,
      items: [],
      ...(input.action === "review" ? { review: { ...form, fields, digest } } : {}),
    }),
    form.appRoot,
  );
  const button = await screen.findByRole("button", { name: "Publish" });
  expect(screen.getByText("Requests")).toBeTruthy();
  expect(screen.getByText("Name")).toBeTruthy();
  expect(screen.getByText("Select · Required")).toBeTruthy();
  expect(screen.getByText("Multi-select")).toBeTruthy();
  expect(screen.queryByText("Text")).toBeNull();
  // What publishing commits to shows without opening Details.
  const kept = screen.getByText(/keeps submissions after the link ends/);
  expect(kept.textContent).toContain("forms.example.test");
  expect(kept.textContent).toContain("can contact other websites");
  expect(kept.closest("details")).toBeNull();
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
  fireEvent.click(screen.getByRole("button", { name: "End link" }));
  expect(await screen.findByText("Server disconnected")).toBeTruthy();
  expect(screen.getByRole("button", { name: "End link" })).toBeTruthy();
  expect(screen.queryByText(/Link ended\./)).toBeNull();
  expect(publishIntake).toHaveBeenCalledWith({ action: "end", deploymentId, workspaceId: "home" });
});

it("leaves a pending confirmation behind when switching forms in Published apps", async () => {
  const other = { ...scoped, appRoot: "orders-form", deploymentId: "other" };
  const { publishIntake } = setup(async () => ({ account, items: [scoped, other] }));
  fireEvent.click(await screen.findByText(form.appRoot));
  fireEvent.click(await screen.findByRole("button", { name: "End link" }));
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to published apps" }));
  fireEvent.click(await screen.findByText(other.appRoot));
  expect(await screen.findByRole("button", { name: "End link" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(publishIntake.mock.calls.some(([input]) => input.action === "end")).toBe(false);
});

it("steps back from ending a link on Escape before closing the panel", async () => {
  vi.stubGlobal("dohcDesktop", {
    publishIntake: async () => ({ account, items: [scoped] }),
    onCloudSessionChanged: () => () => {},
  });
  const close = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <Overlay onClose={close}>
        <CanvasPublish workspaceId="home" appRoot={form.appRoot} />
      </Overlay>
    </WorkspaceSessionProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "End link" }));
  const escape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  escape();
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(close).not.toHaveBeenCalled();
  escape();
  expect(close).toHaveBeenCalledOnce();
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
  await screen.findByText(/Checking the app/);
  rerender(page("other"));
  await screen.findByText(/This account can’t manage/);
  expect(await screen.findByRole("button", { name: "Disconnect" })).toBeTruthy();
  await act(async () =>
    pending.resolve({ account, items: [], review: { ...form, digest: "a".repeat(64) } }),
  );
  expect(screen.queryByRole("button", { name: /^Publish$|Copy link|End link/ })).toBeNull();
  expect(publishIntake.mock.calls.map(([input]) => input.action)).toEqual([
    "list",
    "review",
    "list",
  ]);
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
  fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Network interrupted.");
  const retry = await screen.findByRole("button", { name: "Try again" });
  digest = "b".repeat(64);
  publishIntake.mockClear();
  fireEvent.click(retry);
  expect(await screen.findByRole("button", { name: "Publish" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(publishIntake.mock.calls.map(([input]) => input.action)).not.toContain("publish");
  fireEvent.click(screen.getByRole("button", { name: "Publish" }));
  expect(publishIntake).toHaveBeenLastCalledWith({
    action: "publish",
    workspaceId: "home",
    digest,
  });
});
