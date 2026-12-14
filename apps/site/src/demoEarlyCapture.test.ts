// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderDemoSsr } from "./DemoSsr";
import { installDemoEarlyCapture, type DemoEarlyHandle } from "./demoEarlyCapture";

describe("installDemoEarlyCapture", () => {
  const ssr = renderDemoSsr();
  let handle: DemoEarlyHandle | undefined;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalPlatform = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
    document.body.innerHTML = `<a href="#demo">Try the demo</a><div id="desktop-demo"></div><div id="trip-actions">${ssr.tripActionsHtml}</div>`;
    const host = document.getElementById("desktop-demo")!;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style data-demo-ssr-style></style><div id="root">${ssr.shadowHtml}</div>`;
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    handle?.drainAndStop();
    handle = undefined;
    delete window.__dohcDemoEarly;
    document.body.innerHTML = "";
    if (originalPlatform) Object.defineProperty(Navigator.prototype, "platform", originalPlatform);
  });

  it("keeps Settings disabled and captures a press on either Notices bell before hydration", () => {
    handle = installDemoEarlyCapture();
    const shadow = document.getElementById("desktop-demo")!.shadowRoot!;
    expect(shadow.querySelector('[data-testid="activity-settings"]:disabled')).not.toBeNull();
    const bells = shadow.querySelectorAll<HTMLButtonElement>(
      '[data-testid="notice-center-toggle"]',
    );
    expect(bells).toHaveLength(2);
    for (const bell of bells) bell.click();
    expect(handle.drainAndStop()).toEqual([{ kind: "toggle-notices" }, { kind: "toggle-notices" }]);
  });

  it("opens Chats in a tab and reserves the arrow for the compact list before hydration", () => {
    handle = installDemoEarlyCapture();
    const shadow = document.getElementById("desktop-demo")!.shadowRoot!;
    shadow.querySelector<HTMLButtonElement>('[data-testid="activity-chats"]')!.click();
    shadow.querySelector<HTMLButtonElement>('[data-testid="activity-chat-list"]')!.click();
    expect(handle.drainAndStop()).toEqual([
      { kind: "open-tab", path: "tab://chats" },
      { kind: "select-panel", panel: "chats" },
    ]);
  });

  it("captures pre-entry trip shortcuts, tab close, folders, title edits, checkboxes, and prose coords", () => {
    handle = installDemoEarlyCapture();
    const shadow = document.getElementById("desktop-demo")!.shadowRoot!;

    // Click before main.tsx attaches (Astra B2)
    document.querySelector<HTMLButtonElement>("button[data-demo-trip-path]")!.click();

    const live: unknown[] = [];
    const onWarm = vi.fn();
    const early = handle.attach((action) => live.push(action), onWarm);
    expect(early).toHaveLength(1);
    expect(early[0]).toMatchObject({
      kind: "open-tab",
      fromPage: true,
      path: "tab://app/trip-planner",
    });

    // Tab close button queues close-tab instead of open-tab (Astra B3)
    const guestsTab = shadow.querySelector<HTMLElement>('[role="tab"][data-testid*="guests"]')!;
    guestsTab.querySelector<HTMLButtonElement>("button")!.click();

    // Folder row queues toggle-folder; collection & app folder rows open their targets (Astra B3 / Opus B1 / Neon B1)
    shadow.querySelector<HTMLElement>('[data-testid="tree-row"][data-path="Days"]')!.click();
    shadow.querySelector<HTMLElement>('[data-testid="tree-row"][data-path="guests"]')!.click();
    shadow
      .querySelector<HTMLElement>('[data-testid="tree-row"][data-path="trip-planner"]')!
      .click();
    shadow
      .querySelector<HTMLElement>(
        '[data-testid="tree-row"][data-path="guests"] [data-testid="tree-row-chevron"]',
      )!
      .click();

    // Secondary More actions button warms without opening a tab
    const countBeforeMore = live.length;
    shadow.querySelector<HTMLButtonElement>('button[title="More actions"]')?.click();
    expect(live.length).toBe(countBeforeMore);

    // Checkbox carries expectedText and path (Astra B1)
    const checkbox = shadow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = !checkbox.checked;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    // Title edits coalesce and preserve caret & expectedTitle (Astra B3)
    const titleField = shadow.querySelector<HTMLTextAreaElement>(
      'textarea[data-testid="page-title"]',
    )!;
    titleField.value = "Lisbon 2026";
    titleField.setSelectionRange(11, 11);
    titleField.dispatchEvent(new Event("input", { bubbles: true }));

    // Prose click captures client coordinates (Astra B4 / Opus B2)
    const para = shadow.querySelector<HTMLElement>('[data-demo-preview="true"] p')!;
    para.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 240, clientY: 310 }));

    const all = handle.drainAndStop();
    expect(all.map((a) => a.kind)).toEqual([
      "open-tab",
      "close-tab",
      "toggle-folder",
      "open-tab",
      "open-tab",
      "toggle-folder",
      "toggle-task",
      "edit-title",
      "activate-editor",
    ]);
    expect(all[1]).toMatchObject({ kind: "close-tab", path: expect.stringContaining("guests") });
    expect(all[2]).toEqual({ kind: "toggle-folder", path: "Days" });
    expect(all[3]).toEqual({ kind: "open-tab", path: "guests/dataset.json" });
    expect(all[4]).toEqual({ kind: "open-tab", path: "tab://app/trip-planner" });
    expect(all[5]).toEqual({ kind: "toggle-folder", path: "guests" });
    expect(all[6]).toMatchObject({
      kind: "toggle-task",
      path: "Trip plan.md",
      taskIndex: 0,
      expectedText: expect.any(String),
    });
    expect(all[7]).toMatchObject({
      kind: "edit-title",
      path: "Trip plan.md",
      expectedTitle: "Trip plan",
      title: "Lisbon 2026",
      selectionStart: 11,
      selectionEnd: 11,
    });
    expect(all[8]).toMatchObject({
      kind: "activate-editor",
      target: { x: 240, y: 310 },
    });

    // After drainAndStop, subsequent clicks are ignored (Neon B2)
    document.querySelector<HTMLButtonElement>("button[data-demo-trip-path]")!.click();
    expect(handle.drainAndStop()).toEqual([]);
  });

  it("opens the planner when the visitor tries the demo before hydration", () => {
    handle = installDemoEarlyCapture();
    document
      .querySelector<HTMLAnchorElement>('a[href="#demo"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handle.drainAndStop()).toEqual([{ kind: "open-tab", path: "tab://app/trip-planner" }]);
  });

  it("preserves title focus across synthetic focusout", () => {
    handle = installDemoEarlyCapture();
    const shadow = document.getElementById("desktop-demo")!.shadowRoot!;
    const titleField = shadow.querySelector<HTMLTextAreaElement>(
      'textarea[data-testid="page-title"]',
    )!;
    titleField.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    titleField.value = "Lisbon 2026";
    titleField.setSelectionRange(11, 11);
    titleField.dispatchEvent(new Event("input", { bubbles: true }));
    // Synthetic focusout during React DOM replacement must NOT clear focused
    titleField.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));

    const all = handle.drainAndStop();
    expect(all[0]).toMatchObject({
      kind: "edit-title",
      title: "Lisbon 2026",
      focused: true,
      selectionStart: 11,
      selectionEnd: 11,
    });
  });

  it("sets data-mac on both the SSR window and controls on macOS", () => {
    Object.defineProperty(Navigator.prototype, "platform", {
      configurable: true,
      get: () => "MacIntel",
    });
    handle = installDemoEarlyCapture();
    const shadow = document.getElementById("desktop-demo")!.shadowRoot!;
    expect(shadow.querySelector<HTMLElement>(".demo-window")?.dataset.mac).toBe("");
    expect(shadow.querySelector<HTMLElement>(".demo-window-controls")?.dataset.mac).toBe("");
  });
});
