import type { DemoPanelId } from "./demoPanels";

export type DemoEditorFocusTarget =
  | "start"
  | "end"
  | { x: number; y: number; scrollY?: number; paneScrollTop?: number };

export type DemoPendingAction =
  | { kind: "open-tab"; path: string; fromPage?: boolean }
  | { kind: "close-tab"; path: string }
  | { kind: "select-panel"; panel: Exclude<DemoPanelId, "graph"> }
  | { kind: "toggle-sidebar" }
  | { kind: "toggle-folder"; path: string }
  | {
      kind: "toggle-task";
      path: string;
      taskIndex: number;
      expectedText: string;
      checked: boolean;
    }
  | {
      kind: "edit-title";
      path: string;
      expectedTitle: string;
      title: string;
      focused: boolean;
      selectionStart: number | null;
      selectionEnd: number | null;
    }
  | { kind: "activate-editor"; target?: DemoEditorFocusTarget }
  | { kind: "open-wikilink"; target: string }
  | { kind: "open-quick-open" }
  | { kind: "toggle-notices" }
  | { kind: "phone-view"; view: DemoPanelId };

export type DemoEarlyHandle = {
  /** Connects main.tsx so already-queued and future actions trigger mount/preloads. */
  attach(onAction: (action: DemoPendingAction) => void, onWarm: () => void): DemoPendingAction[];
  /** Atomically removes early listeners and returns every queued action not yet drained. */
  drainAndStop(): DemoPendingAction[];
};

declare global {
  interface Window {
    __dohcDemoEarly?: DemoEarlyHandle;
  }
}

const PLANNER_TAB = "tab://app/trip-planner";
export const DEMO_LINKS = 'a[href="#demo"], a[href="/#demo"]';

export function listenForDemoLinks(open: () => void) {
  const handle = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    if (event.target instanceof Element && event.target.closest(DEMO_LINKS)) open();
  };
  document.addEventListener("click", handle);
  return () => document.removeEventListener("click", handle);
}

function pathFromTabTestId(testId: string): string | null {
  if (!testId.startsWith("tab-")) return null;
  const raw = testId.slice("tab-".length);
  return raw.startsWith("dohc://") ? `tab://${raw.slice("dohc://".length)}` : raw;
}

/**
 * Syncs the build-time SSR demo window's theme and macOS chrome insets before
 * first paint, and captures early clicks/edits across the demo links, trip
 * shortcuts, and shadow DOM until React commits the interactive demo.
 */
export function installDemoEarlyCapture(): DemoEarlyHandle {
  if (typeof window !== "undefined" && window.__dohcDemoEarly) {
    return window.__dohcDemoEarly;
  }

  const host = typeof document !== "undefined" ? document.getElementById("desktop-demo") : null;
  const shadow = host?.shadowRoot ?? null;
  const ssrWin = shadow?.querySelector<HTMLElement>(".demo-window[data-ssr]") ?? null;
  const ssrPath = ssrWin?.dataset.ssrPath ?? "Trip plan.md";

  const syncSsrTheme = () => {
    const win = shadow?.querySelector<HTMLElement>(".demo-window[data-ssr]");
    if (win) {
      win.dataset.theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    }
  };
  syncSsrTheme();

  if (shadow && /Mac|iP(hone|[oa]d)/.test(navigator.platform)) {
    if (ssrWin) ssrWin.dataset.mac = "";
    const controls = shadow.querySelector<HTMLElement>(".demo-window-controls");
    if (controls) controls.dataset.mac = "";
  }

  let themeObserver: MutationObserver | null = null;
  if (shadow && typeof MutationObserver !== "undefined") {
    themeObserver = new MutationObserver(syncSsrTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  const queue: DemoPendingAction[] = [];
  if (typeof window !== "undefined" && window.location.hash === "#demo") {
    queue.push({ kind: "open-tab", path: PLANNER_TAB });
  }

  let stopped = false;
  let titleFocused = false;
  let onActionCb: ((action: DemoPendingAction) => void) | null = null;
  let onWarmCb: (() => void) | null = null;

  const isTitleField = (target: EventTarget | null): target is HTMLTextAreaElement =>
    target instanceof HTMLTextAreaElement && target.dataset.testid === "page-title";

  const push = (action: DemoPendingAction) => {
    if (stopped) return;
    if (action.kind === "edit-title") {
      // Coalesce consecutive title edits so only the latest typed value & caret replay.
      const existing = queue.findIndex((item) => item.kind === "edit-title");
      if (existing >= 0) queue.splice(existing, 1);
    }
    queue.push(action);
    onActionCb?.(action);
  };

  const warm = () => {
    if (!stopped) onWarmCb?.();
  };

  const syncTitleAction = (field: HTMLTextAreaElement, focused: boolean) => {
    push({
      kind: "edit-title",
      path: ssrPath,
      expectedTitle: field.defaultValue,
      title: field.value.replace(/[\r\n]+/g, " "),
      focused,
      selectionStart: field.selectionStart,
      selectionEnd: field.selectionEnd,
    });
  };

  const clearTitleFocus = () => {
    titleFocused = false;
    for (const item of queue) {
      if (item.kind === "edit-title") item.focused = false;
    }
  };

  const stopDemoLinks = listenForDemoLinks(() => push({ kind: "open-tab", path: PLANNER_TAB }));

  const onDocumentClick = (event: MouseEvent) => {
    if (stopped) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const tripBtn = target.closest<HTMLButtonElement>("button[data-demo-trip-path]");
    if (tripBtn?.dataset.demoTripPath) {
      document.getElementById("demo")?.scrollIntoView();
      push({ kind: "open-tab", path: tripBtn.dataset.demoTripPath, fromPage: true });
    }
  };

  // Track user-initiated focus changes away from the SSR title field without
  // listening to focusout (which Chromium fires when React replaces the SSR DOM).
  const onDocumentPointerDown = (event: PointerEvent) => {
    if (stopped || !titleFocused) return;
    const path = event.composedPath();
    if (!path.some((node) => isTitleField(node))) {
      clearTitleFocus();
    }
  };

  const onShadowChange = (event: Event) => {
    if (stopped) return;
    const target = event.target;
    if (
      target instanceof HTMLInputElement &&
      target.type === "checkbox" &&
      target.dataset.demoTaskIndex !== undefined
    ) {
      const taskIndex = Number(target.dataset.demoTaskIndex);
      const expectedText = target.dataset.demoTaskText ?? "";
      target.closest("li")?.setAttribute("data-checked", String(target.checked));
      push({
        kind: "toggle-task",
        path: ssrPath,
        taskIndex,
        expectedText,
        checked: target.checked,
      });
    }
  };

  const onShadowFocusIn = (event: Event) => {
    if (stopped) return;
    if (isTitleField(event.target)) {
      titleFocused = true;
      syncTitleAction(event.target, true);
      warm();
    } else if (titleFocused) {
      clearTitleFocus();
    }
  };

  const onShadowInput = (event: Event) => {
    if (stopped) return;
    if (isTitleField(event.target)) {
      titleFocused = true;
      syncTitleAction(event.target, true);
    }
  };

  const onShadowSelectionUpdate = (event: Event) => {
    if (stopped) return;
    if (isTitleField(event.target) && titleFocused) {
      syncTitleAction(event.target, true);
    }
  };

  const onShadowKeyDown = (event: Event) => {
    if (stopped || !(event instanceof KeyboardEvent)) return;
    if (!isTitleField(event.target)) return;
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      clearTitleFocus();
      push({ kind: "activate-editor", target: "start" });
    } else if (event.key === "Tab") {
      clearTitleFocus();
    }
  };

  const onShadowClick = (event: Event) => {
    if (stopped) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    if (
      target.closest(
        'input[type="checkbox"], label:has(input[type="checkbox"]), textarea[data-testid="page-title"]',
      )
    ) {
      warm();
      return;
    }

    const wikilink = target.closest<HTMLElement>("[data-wikilink-target]");
    if (wikilink?.dataset.wikilinkTarget) {
      push({ kind: "open-wikilink", target: wikilink.dataset.wikilinkTarget });
      return;
    }

    const tab = target.closest<HTMLElement>('[role="tab"][data-testid^="tab-"]');
    const tabPath = tab?.dataset.testid ? pathFromTabTestId(tab.dataset.testid) : null;
    if (tabPath) {
      if (target.closest("button")) {
        push({ kind: "close-tab", path: tabPath });
      } else {
        push({ kind: "open-tab", path: tabPath });
      }
      return;
    }

    if (target.closest('[data-testid="notice-center-toggle"]')) {
      push({ kind: "toggle-notices" });
      return;
    }

    const activity = target.closest<HTMLElement>('button[data-testid^="activity-"]');
    if (activity?.dataset.testid) {
      const id = activity.dataset.testid.slice("activity-".length);
      if (id === "graph") push({ kind: "open-tab", path: "tab://graph" });
      else if (id === "chats") push({ kind: "open-tab", path: "tab://chats" });
      else if (id === "chat-list") push({ kind: "select-panel", panel: "chats" });
      else if (id === "explorer" || id === "search" || id === "history") {
        push({ kind: "select-panel", panel: id });
      } else {
        warm();
      }
      return;
    }

    const phoneButton = target.closest<HTMLElement>("[data-demo-phone-view]");
    if (phoneButton?.dataset.demoPhoneView) {
      push({ kind: "phone-view", view: phoneButton.dataset.demoPhoneView as DemoPanelId });
      return;
    }

    if (target.closest('[data-testid="titlebar-quick-open"]')) {
      push({ kind: "open-quick-open" });
      return;
    }

    if (target.closest('[data-testid="titlebar-layout-controls"] button')) {
      push({ kind: "toggle-sidebar" });
      return;
    }

    // Secondary buttons beside/inside sidebar rows (More actions, Collections tray toggle).
    if (
      target.closest('button[title="More actions"], [data-testid="sidebar-app-collections-toggle"]')
    ) {
      warm();
      return;
    }

    const appRow = target.closest<HTMLElement>('[data-testid="sidebar-app-row"][data-app-root]');
    if (appRow?.dataset.appRoot) {
      push({
        kind: "open-tab",
        path: `tab://app/${encodeURIComponent(appRow.dataset.appRoot)}`,
      });
      return;
    }

    const collectionRow = target.closest<HTMLElement>(
      '[data-testid="collection-row"][data-dataset-path]',
    );
    if (collectionRow?.dataset.datasetPath) {
      push({ kind: "open-tab", path: collectionRow.dataset.datasetPath });
      return;
    }

    const treeRow = target.closest<HTMLElement>('[data-testid="tree-row"][data-path]');
    if (treeRow?.dataset.path) {
      const path = treeRow.dataset.path;
      if (treeRow.dataset.kind === "folder") {
        if (target.closest('[data-testid="tree-row-chevron"]')) {
          push({ kind: "toggle-folder", path });
        } else if (treeRow.dataset.app === "true") {
          push({ kind: "open-tab", path: `tab://app/${encodeURIComponent(path)}` });
        } else if (treeRow.dataset.collection === "true") {
          push({ kind: "open-tab", path: `${path}/dataset.json` });
        } else {
          push({ kind: "toggle-folder", path });
        }
      } else {
        push({ kind: "open-tab", path });
      }
      return;
    }

    const pinnedRow = target.closest<HTMLElement>('[data-testid="sidebar-pinned-row"][data-path]');
    if (pinnedRow?.dataset.path) {
      push({ kind: "open-tab", path: pinnedRow.dataset.path });
      return;
    }

    const preview = target.closest<HTMLElement>('[data-demo-preview="true"]');
    if (preview && !target.closest("a")) {
      const pane = preview.closest<HTMLElement>("[data-dohc-doc-pane]");
      const point =
        event instanceof MouseEvent && (event.clientX !== 0 || event.clientY !== 0)
          ? {
              x: event.clientX,
              y: event.clientY,
              scrollY: window.scrollY,
              paneScrollTop: pane?.scrollTop ?? 0,
            }
          : undefined;
      push({ kind: "activate-editor", ...(point ? { target: point } : {}) });
      return;
    }

    warm();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("click", onDocumentClick);
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
  }
  shadow?.addEventListener("change", onShadowChange);
  shadow?.addEventListener("focusin", onShadowFocusIn);
  shadow?.addEventListener("input", onShadowInput);
  shadow?.addEventListener("keyup", onShadowSelectionUpdate);
  shadow?.addEventListener("mouseup", onShadowSelectionUpdate);
  shadow?.addEventListener("select", onShadowSelectionUpdate);
  shadow?.addEventListener("keydown", onShadowKeyDown);
  shadow?.addEventListener("click", onShadowClick);

  const handle: DemoEarlyHandle = {
    attach(onAction, onWarm) {
      onActionCb = onAction;
      onWarmCb = onWarm;
      return [...queue];
    },
    drainAndStop() {
      if (!stopped) {
        stopped = true;
        stopDemoLinks();
        if (typeof document !== "undefined") {
          document.removeEventListener("click", onDocumentClick);
          document.removeEventListener("pointerdown", onDocumentPointerDown, true);
        }
        shadow?.removeEventListener("change", onShadowChange);
        shadow?.removeEventListener("focusin", onShadowFocusIn);
        shadow?.removeEventListener("input", onShadowInput);
        shadow?.removeEventListener("keyup", onShadowSelectionUpdate);
        shadow?.removeEventListener("mouseup", onShadowSelectionUpdate);
        shadow?.removeEventListener("select", onShadowSelectionUpdate);
        shadow?.removeEventListener("keydown", onShadowKeyDown);
        shadow?.removeEventListener("click", onShadowClick);
        themeObserver?.disconnect();
        themeObserver = null;
        if (typeof window !== "undefined" && window.__dohcDemoEarly === handle) {
          delete window.__dohcDemoEarly;
        }
      }
      return queue.splice(0, queue.length);
    },
  };

  if (typeof window !== "undefined") {
    window.__dohcDemoEarly = handle;
  }
  return handle;
}
