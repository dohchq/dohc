// @vitest-environment jsdom
import { joinComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type BrowserViewEvent } from "../../ipc/bridgeContract";
import type { MenuEntry, MenuItem } from "../ui/Menu";
import { AgentLightsContext } from "./AgentLight";
import { createAgentLights } from "./agentLights";
import { CanvasBrowser } from "./CanvasBrowser";
import type { CanvasContext } from "./types";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import { WidgetFrame } from "./WidgetSettings";
import { recordShakes } from "../shakes.testSupport";

const menu = vi.hoisted(() => ({ items: [] as readonly MenuEntry[] }));
vi.mock(import("../ui/Menu"), async (importOriginal) => ({
  ...(await importOriginal()),
  Menu: ({ items }: { items: readonly MenuEntry[] }) => {
    menu.items = items;
    return <></>;
  },
}));

let emit: (event: BrowserViewEvent) => void = () => {};
const browserView = vi.fn();
beforeEach(() => {
  localStorage.clear();
  browserView
    .mockReset()
    .mockImplementation(async (request: { action: string; viewId: string }) =>
      request.action === "open"
        ? { kind: "opened", viewId: request.viewId, partition: "dohc-launch:token" }
        : { kind: "done", viewId: request.viewId },
    );
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    browserView,
    onBrowserViewEvent: (listener: typeof emit) => {
      emit = listener;
      return () => {};
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function context(): CanvasContext {
  return {
    workspaceId: "home",
    channel: { id: "shop", type: "chat" } as CanvasContext["channel"],
    folder: "Shop",
    files: [],
    folders: [],
    title: "Shop",
    settings: null,
    revision: 0,
    open: vi.fn(),
    report: vi.fn(),
    refuseAdd: vi.fn(),
    notice: vi.fn(),
    refresh: vi.fn(),
    openSettings: vi.fn(),
  };
}
const placement = {
  id: "11111111-1111-4111-8111-111111111111",
  bounds: { x: 100, y: 50, width: 700, height: 500 },
  z: 1,
  source: null,
};
type Overrides = Partial<Parameters<typeof CanvasBrowser>[0]>;
function browser(ctx: CanvasContext, overrides: Overrides = {}) {
  return (
    <WidgetFrame title="Docs" actions={[]}>
      <CanvasBrowser
        ctx={ctx}
        canvasId="22222222-2222-4222-8222-222222222222"
        placement={placement}
        source={{ kind: "browser", url: "https://example.com/", profile: "default" }}
        running={false}
        onOpen={vi.fn()}
        onPause={vi.fn()}
        onSaveStart={vi.fn()}
        {...overrides}
      />
    </WidgetFrame>
  );
}
const row = (id: string) =>
  menu.items.find(
    (item): item is MenuItem => typeof item === "object" && "id" in item && item.id === id,
  );
const viewId = () => browserView.mock.calls[0]![0].viewId as string;
const state = (url: string, more: Partial<Extract<BrowserViewEvent, { kind: "state" }>> = {}) =>
  emit({
    kind: "state",
    viewId: viewId(),
    url,
    title: "",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    failed: null,
    crashed: false,
    profile: "default",
    control: "none",
    auth: null,
    ...more,
  });

it("waits behind its address and opens nothing until someone asks", () => {
  const onOpen = vi.fn();
  const ctx = context();
  render(
    browser(ctx, {
      onOpen,
      source: {
        kind: "browser",
        url: "https://example.com/a",
        title: "Docs",
        profile: "incognito",
      },
    }),
  );
  expect(screen.getByText("Incognito")).toBeTruthy();
  expect(screen.getByText("https://example.com/a")).toBeTruthy();
  expect(browserView).not.toHaveBeenCalled();
  expect(document.querySelector("webview")).toBeNull();
  expect(row("start")).toBeUndefined();
  expect(row("pause")).toBeUndefined();
  fireEvent.click(screen.getByTestId("browser-open"));
  expect(onOpen).toHaveBeenCalledOnce();
  act(() => row("room")!.onSelect());
  expect(ctx.open).toHaveBeenCalledWith({ kind: "room" });
});

it("keeps a running page on its first address and profile, and closes it when it goes", async () => {
  const ctx = context();
  const view = render(browser(ctx, { running: true }));
  await act(async () => {});
  expect(browserView).toHaveBeenCalledWith({
    action: "open",
    workspaceId: "home",
    viewId: viewId(),
    canvasId: "22222222-2222-4222-8222-222222222222",
    placementId: placement.id,
    url: "https://example.com/",
    profile: "default",
  });
  const page = document.querySelector("webview")!;
  expect(page.getAttribute("src")).toBe("about:blank");
  expect(page.getAttribute("partition")).toBe("dohc-launch:token");
  view.rerender(
    browser(ctx, {
      running: true,
      source: { kind: "browser", url: "https://elsewhere.example/", profile: "incognito" },
    }),
  );
  await act(async () => {});
  expect(browserView).toHaveBeenCalledOnce();
  view.unmount();
  expect(browserView).toHaveBeenLastCalledWith({
    action: "close",
    workspaceId: "home",
    viewId: viewId(),
  });
});

it("shakes the widget for a download the person's own click began, not one the page began", async () => {
  render(
    <div className="cv-card">
      <div className="cv-head" />
      {browser(context(), { running: true })}
    </div>,
  );
  await act(async () => {});
  const blocked = (asked: boolean) =>
    act(() => emit({ viewId: viewId(), kind: "download-blocked", filename: "a.zip", asked }));
  const shaken = recordShakes();
  blocked(false);
  expect(shaken).toEqual([]);
  blocked(true);
  expect(shaken).toEqual([document.querySelector(".cv-head")]);
});

it("follows the page and navigates only to an address it can open", async () => {
  const onTitle = vi.fn();
  render(browser(context(), { running: true, onTitle }));
  await act(async () => {});
  act(() =>
    state("https://example.com/docs", { title: "Docs\nhome", canGoBack: true, loading: true }),
  );
  expect(onTitle).toHaveBeenLastCalledWith("Docs home");
  const address = screen.getByRole<HTMLInputElement>("textbox", { name: "Web address" });
  expect(address.value).toBe("https://example.com/docs");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Back" }).disabled).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Forward" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(browserView).toHaveBeenLastCalledWith(expect.objectContaining({ action: "stop" }));

  act(() => address.focus());
  fireEvent.change(address, { target: { value: "javascript:alert(1)" } });
  const shaken = recordShakes();
  fireEvent.submit(address.form!);
  expect(shaken).toEqual([address]);
  expect(screen.getByRole("alert").textContent).toBe(
    "Use an address that starts with http:// or https://.",
  );
  expect(browserView).not.toHaveBeenLastCalledWith(expect.objectContaining({ action: "navigate" }));
  fireEvent.keyDown(address, { key: "Escape" });
  expect(address.value).toBe("https://example.com/docs");

  act(() => address.focus());
  fireEvent.change(address, { target: { value: "localhost:3000/app" } });
  fireEvent.submit(address.form!);
  expect(browserView).toHaveBeenLastCalledWith({
    action: "navigate",
    workspaceId: "home",
    viewId: viewId(),
    url: "http://localhost:3000/app",
  });
});

it("hands the page and its selection to the Room draft without sending it", async () => {
  const ctx = context();
  const key = "dohc:room:" + JSON.stringify(["home", "shop"]);
  localStorage.setItem(key, joinComposerDraft("Earlier words", []));
  render(browser(ctx, { running: true }));
  await act(async () => {});
  act(() => state("https://example.com/cb?code=secret#frag", { title: "Callback" }));
  act(() =>
    emit({
      kind: "context-action",
      viewId: viewId(),
      action: "add-to-room-draft",
      selectionText: " Line one\nLine two ",
    }),
  );
  expect(localStorage.getItem(key)).toContain(
    "Earlier words\n\n> Line one\n> Line two\n> Callback · https://example.com/cb",
  );
  expect(ctx.open).toHaveBeenCalledWith({ kind: "room" });
  // A title Chromium made from the address carries what the address hid.
  act(() =>
    state("https://example.com/cb?code=secret#frag", { title: "example.com/cb?code=secret" }),
  );
  act(() => emit({ kind: "context-action", viewId: viewId(), action: "add-to-room-draft" }));
  expect(localStorage.getItem(key)).toContain(
    "> Callback · https://example.com/cb\n\n> https://example.com/cb",
  );
  expect(localStorage.getItem(key)).not.toContain("secret");
});

it("can be paused and opened elsewhere when its page could not open or stopped working", async () => {
  const onPause = vi.fn();
  browserView.mockRejectedValueOnce(new Error("gone"));
  render(browser(context(), { running: true, onPause }));
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toContain("dohc could not open this page.");
  expect(row("devtools")).toBeUndefined();
  act(() => row("pause")!.onSelect());
  expect(onPause).toHaveBeenCalledOnce();
  // A typed address opens a new page rather than steering the one that failed.
  const address = screen.getByRole<HTMLInputElement>("textbox", { name: "Web address" });
  act(() => address.focus());
  fireEvent.change(address, { target: { value: "example.org/next" } });
  fireEvent.submit(address.form!);
  await act(async () => {});
  expect(browserView).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "open", url: "https://example.org/next" }),
  );
  expect(browserView).not.toHaveBeenCalledWith(expect.objectContaining({ action: "navigate" }));

  act(() => state("https://example.org/next", { crashed: true }));
  act(() =>
    emit({
      kind: "shortcut",
      viewId: viewId(),
      key: "F5",
      code: "F5",
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
    }),
  );
  await act(async () => {});
  expect(browserView).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "open", url: "https://example.org/next" }),
  );
  expect(browserView).not.toHaveBeenCalledWith(expect.objectContaining({ action: "reload" }));
});

it("lights a page while an agent controls it, and not once it crashes or closes", async () => {
  const lights = createAgentLights();
  const at = { lights, canvasId: "c", roomId: "r" };
  const lit = () => lights.find((key) => key.startsWith("page:c/")).lit;
  const url = "https://example.com/";
  const { unmount } = render(
    <AgentLightsContext value={at}>{browser(context(), { running: true })}</AgentLightsContext>,
  );
  await act(async () => {});
  act(() => state(url));
  expect(lit()).toBe(false);
  act(() => state(url, { control: "agent" }));
  expect(lit()).toBe(true);
  act(() => state(url, { control: "human" }));
  expect(lit()).toBe(false);
  act(() => state(url, { control: "agent" }));
  act(() => state(url, { control: "agent", crashed: true }));
  expect(lit()).toBe(false);
  act(() => state(url, { control: "agent" }));
  expect(lit()).toBe(true);
  unmount();
  expect(lit()).toBe(false);
});

it("marks a page once an agent has worked in it, and not when a person takes it over", async () => {
  const seen = { show: vi.fn(), markUnseen: vi.fn() };
  render(
    <SeenWidgetProvider seen={seen as never} id="p">
      {browser(context(), { running: true })}
    </SeenWidgetProvider>,
  );
  await act(async () => {});
  const url = "https://example.com/";
  act(() => state(url, { control: "human" }));
  act(() => state(url, { control: "none" }));
  act(() => state(url, { control: "agent" }));
  act(() => state(url, { control: "human" }));
  expect(seen.markUnseen).not.toHaveBeenCalled();
  act(() => state(url, { control: "agent" }));
  act(() => state(url, { control: "none" }));
  expect(seen.markUnseen.mock.calls).toEqual([["p"]]);
});

it("asks only the person to sign in, and shows when an agent is using the page", async () => {
  render(browser(context(), { running: true }));
  await act(async () => {});
  act(() => state("https://example.com/", { control: "agent" }));
  expect(screen.getByRole("status").textContent).toBe("Agent in control");
  const auth = { challengeId: "c1", host: "intranet.example:8080", realm: "Staff" };
  act(() => state("https://example.com/", { auth }));
  expect(screen.queryByText("Agent in control")).toBeNull();
  const prompt = screen.getByRole("form", { name: "Sign in to intranet.example:8080" });
  expect(prompt.textContent).toContain("The site says: “Staff”");
  const password = screen.getByLabelText<HTMLInputElement>("Password");
  expect(password.type).toBe("password");
  fireEvent.change(screen.getByLabelText("Username"), { target: { value: "ada" } });
  fireEvent.change(password, { target: { value: "hunter2" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(browserView).toHaveBeenLastCalledWith({
    action: "auth",
    workspaceId: "home",
    viewId: viewId(),
    challengeId: "c1",
    username: "ada",
    password: "hunter2",
  });
  act(() => state("https://example.com/", { auth: { ...auth, challengeId: "c2" } }));
  expect(screen.getByLabelText<HTMLInputElement>("Password").value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(browserView).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "auth", challengeId: "c2", cancel: true }),
  );
  // Escape dismisses the prompt as a browser's own does, and goes no further.
  act(() => state("https://example.com/", { auth: { ...auth, challengeId: "c3" } }));
  const outside = vi.fn();
  document.addEventListener("keydown", outside);
  const username = screen.getByLabelText("Username");
  fireEvent.keyDown(username, { key: "Escape", isComposing: true });
  expect(browserView).not.toHaveBeenLastCalledWith(expect.objectContaining({ challengeId: "c3" }));
  fireEvent.keyDown(username, { key: "Escape" });
  document.removeEventListener("keydown", outside);
  expect(browserView).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "auth", challengeId: "c3", cancel: true }),
  );
  expect(outside).toHaveBeenCalledOnce();
  act(() => state("https://example.com/"));
  expect(screen.queryByRole("form")).toBeNull();
});

it("marks a start page changed elsewhere once it shows, and not one set here", async () => {
  const seen = new SeenCanvas("home", "browser");
  let saves = false;
  const lit = () => seen.beat("a") > 0;
  const at = (url: string, running: boolean) => (
    <SeenWidgetProvider seen={seen} id="a">
      {browser(context(), {
        running,
        source: { kind: "browser", url, profile: "default" },
        onSaveStart: () => saves,
      })}
    </SeenWidgetProvider>
  );
  const view = render(at("https://example.com/", false));
  view.rerender(at("https://example.com/", true));
  await act(async () => {});
  // The open page stays where it is.
  view.rerender(at("https://example.com/new", true));
  expect(lit()).toBe(false);
  view.rerender(at("https://example.com/new", false));
  expect(lit()).toBe(true);
  seen.seen("a");

  view.rerender(at("https://example.com/new", true));
  await act(async () => {});
  const viewId = browserView.mock.calls.at(-1)![0].viewId;
  act(() =>
    emit({
      kind: "state",
      viewId,
      url: "https://example.com/mine",
      title: "Mine",
      loading: false,
      canGoBack: true,
      canGoForward: false,
    } as BrowserViewEvent),
  );
  const start = menu.items.find(
    (item) => item !== "separator" && "label" in item && item.label === "Set start page",
  );
  // The layout refused it, so the same page set elsewhere is news.
  act(() => (start as MenuItem).onSelect());
  view.rerender(at("https://example.com/mine", false));
  expect(lit()).toBe(true);
  view.rerender(at("https://example.com/new", false));
  expect(lit()).toBe(false);
  view.rerender(at("https://example.com/new", true));
  saves = true;
  act(() => (start as MenuItem).onSelect());
  view.rerender(at("https://example.com/mine", true));
  view.rerender(at("https://example.com/mine", false));
  expect(lit()).toBe(false);
});

it("asks the canvas for a start page too long to keep, which answers for it", async () => {
  const onSaveStart = vi.fn(() => false);
  render(browser(context(), { running: true, onSaveStart }));
  await act(async () => {});
  const { viewId } = browserView.mock.calls.at(-1)![0];
  const url = "https://example.com/" + "a".repeat(20_000);
  act(() =>
    emit({
      kind: "state",
      viewId,
      url,
      title: "Long",
      loading: false,
      canGoBack: true,
      canGoForward: false,
    } as BrowserViewEvent),
  );
  const start = menu.items.find(
    (item) => item !== "separator" && "label" in item && item.label === "Set start page",
  );
  act(() => (start as MenuItem).onSelect());
  expect(onSaveStart).toHaveBeenCalledExactlyOnceWith(url, "Long");
});
