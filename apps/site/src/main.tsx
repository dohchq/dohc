import type { Root } from "react-dom/client";
import type { DemoPendingAction } from "./ProductDemo";
import type { DemoPanelId } from "./demoPanels";

const host = document.getElementById("desktop-demo");

if (host) {
  const nav = document.querySelector<HTMLElement>(".nav");
  if (nav) {
    new ResizeObserver(() =>
      host.style.setProperty("--dohc-page-covered-top", `${nav.offsetHeight}px`),
    ).observe(nav);
  }

  let mounted = false;
  let hydrated = false;
  let reactRoot: Root | undefined;
  let stopKeyboardNavigation: (() => void) | undefined;
  const pendingActions: DemoPendingAction[] = [];

  const jobHost = document.getElementById("demo-job");
  const tripActions = document.getElementById("trip-actions");
  const hasSsrShadow = Boolean(host.shadowRoot?.querySelector("style[data-demo-ssr-style]"));

  // Keep the SSR demo window's theme synced if the visitor toggles light/dark
  // before React finishes hydrating.
  let stopSsrThemeObserver: (() => void) | undefined;
  if (host.shadowRoot) {
    const syncSsrTheme = () => {
      const win = host.shadowRoot?.querySelector<HTMLElement>(".demo-window[data-ssr]");
      if (win)
        win.dataset.theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    };
    syncSsrTheme();
    const observer = new MutationObserver(syncSsrTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    stopSsrThemeObserver = () => observer.disconnect();
  }

  const pathFromTabTestId = (testId: string): string | null => {
    if (!testId.startsWith("tab-")) return null;
    const raw = testId.slice("tab-".length);
    return raw.startsWith("dohc://") ? `tab://${raw.slice("dohc://".length)}` : raw;
  };

  const preloadForAction = (action: DemoPendingAction) => {
    if (action.kind === "open-tab") {
      if (action.path.startsWith("tab://app/")) {
        void import("./DemoAppFrame");
        const appRoot = decodeURIComponent(action.path.slice("tab://app/".length));
        void import("./demoAppBundles").then((m) => m.loadDemoAppBundle(appRoot).catch(() => {}));
      } else if (action.path.startsWith("tab://data-collection/")) {
        void import("./DemoCollectionView");
      } else if (action.path === "tab://graph") {
        void import("./DemoGraphView");
      } else if (action.path === "tab://chats") {
        void import("./DemoChatsView");
      }
    } else if (action.kind === "open-history") {
      void import("./DemoHistoryView");
    } else if (action.kind === "activate-editor") {
      void import("./DemoMarkdownEditor");
    } else if (action.kind === "select-panel") {
      if (action.panel === "search") void import("./DemoSearchView");
      else if (action.panel === "chats") void import("./DemoChatsView");
      else if (action.panel === "history") void import("./DemoHistoryView");
    } else if (action.kind === "open-channel") {
      void import("./DemoChatsView");
    } else if (action.kind === "open-quick-open") {
      void import("./DemoOverlays");
    }
  };

  const queueAction = (action: DemoPendingAction) => {
    if (hydrated) return;
    pendingActions.push(action);
    preloadForAction(action);
    void mount();
  };

  const onJobClick = (event: MouseEvent) => {
    if (hydrated) return;
    const button =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-demo-job-target]")
        : null;
    if (!button) return;
    const target = button.dataset.demoJobTarget;
    if (!target) return;
    document.getElementById("demo")?.scrollIntoView();
    if (target === "history") queueAction({ kind: "open-history", fromPage: true });
    else queueAction({ kind: "open-tab", path: target, fromPage: true, showGuest: true });
  };

  const onTripClick = (event: MouseEvent) => {
    if (hydrated) return;
    const button =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-demo-trip-path]")
        : null;
    const path = button?.dataset.demoTripPath;
    if (!path) return;
    document.getElementById("demo")?.scrollIntoView();
    queueAction({ kind: "open-tab", path, fromPage: true });
  };

  const onShadowChange = (event: Event) => {
    if (hydrated) return;
    const target = event.target;
    if (
      target instanceof HTMLInputElement &&
      target.type === "checkbox" &&
      target.dataset.demoTaskIndex !== undefined
    ) {
      const taskIndex = Number(target.dataset.demoTaskIndex);
      target.closest("li")?.setAttribute("data-checked", String(target.checked));
      queueAction({ kind: "toggle-task", taskIndex, checked: target.checked });
    }
  };

  const onShadowClick = (event: Event) => {
    if (hydrated) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("input[type='checkbox'], label:has(input[type='checkbox'])")) return;

    const wikilink = target.closest<HTMLElement>("[data-wikilink-target]");
    if (wikilink?.dataset.wikilinkTarget) {
      queueAction({ kind: "open-wikilink", target: wikilink.dataset.wikilinkTarget });
      return;
    }
    const tab = target.closest<HTMLElement>('[role="tab"][data-testid^="tab-"]');
    const tabPath = tab?.dataset.testid ? pathFromTabTestId(tab.dataset.testid) : null;
    if (tabPath) {
      queueAction({ kind: "open-tab", path: tabPath });
      return;
    }
    const activity = target.closest<HTMLElement>('[data-testid^="activity-"]');
    if (activity?.dataset.testid) {
      const id = activity.dataset.testid.slice("activity-".length);
      if (id === "graph") queueAction({ kind: "open-tab", path: "tab://graph" });
      else if (id === "explorer" || id === "search" || id === "chats" || id === "history")
        queueAction({ kind: "select-panel", panel: id });
      else void mount();
      return;
    }
    const phoneButton = target.closest<HTMLElement>("[data-demo-phone-view]");
    if (phoneButton?.dataset.demoPhoneView) {
      queueAction({ kind: "phone-view", view: phoneButton.dataset.demoPhoneView as DemoPanelId });
      return;
    }
    if (target.closest('[data-testid="titlebar-quick-open"]')) {
      queueAction({ kind: "open-quick-open" });
      return;
    }
    if (target.closest('[data-testid="titlebar-layout-controls"] button')) {
      queueAction({ kind: "toggle-sidebar" });
      return;
    }
    const appRow = target.closest<HTMLElement>('[data-testid="sidebar-app-row"][data-app-root]');
    if (appRow?.dataset.appRoot) {
      queueAction({
        kind: "open-tab",
        path: `tab://app/${encodeURIComponent(appRow.dataset.appRoot)}`,
      });
      return;
    }
    const row = target.closest<HTMLElement>("[data-path]");
    if (row?.dataset.path) {
      queueAction({ kind: "open-tab", path: row.dataset.path });
      return;
    }
    if (target.closest('[data-demo-preview="true"]') && !target.closest("a")) {
      queueAction({ kind: "activate-editor" });
      return;
    }
    void mount();
  };

  jobHost?.addEventListener("click", onJobClick);
  tripActions?.addEventListener("click", onTripClick);
  host.shadowRoot?.addEventListener("change", onShadowChange);
  host.shadowRoot?.addEventListener("click", onShadowClick);

  const removeEarlyListeners = () => {
    jobHost?.removeEventListener("click", onJobClick);
    tripActions?.removeEventListener("click", onTripClick);
    host.shadowRoot?.removeEventListener("change", onShadowChange);
    host.shadowRoot?.removeEventListener("click", onShadowClick);
    stopSsrThemeObserver?.();
    stopSsrThemeObserver = undefined;
  };

  const showFailure = () => {
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent =
      ".demo-error{display:flex;height:100%;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px;text-align:center;font:400 14px/1.5 var(--font-sans,system-ui,sans-serif);color:var(--dohc-muted,#55524a);background:var(--dohc-bg,#faf9f5)}.demo-error button{padding:8px 16px;border:1px solid var(--dohc-line,#e4e1d8);border-radius:6px;background:var(--dohc-panel,#f3f1ea);color:var(--dohc-ink,#1c1b18);font:inherit;cursor:pointer}";
    const wrap = document.createElement("div");
    wrap.className = "demo-error";
    wrap.setAttribute("role", "status");
    const message = document.createElement("p");
    message.textContent = "The demo could not load. Try again.";
    const retryButton = document.createElement("button");
    retryButton.type = "button";
    retryButton.textContent = "Try again";
    retryButton.addEventListener("click", () => {
      void mount();
    });
    wrap.append(message, retryButton);
    shadow.replaceChildren(style, wrap);
  };

  const failed = (error: unknown) => {
    console.error("Unable to load the interactive dohc demo", error);
    queueMicrotask(() => {
      reactRoot?.unmount();
      reactRoot = undefined;
      stopKeyboardNavigation?.();
      stopKeyboardNavigation = undefined;
      mounted = false;
      hydrated = false;
      showFailure();
    });
  };

  const mount = async () => {
    if (mounted) return;
    mounted = true;
    try {
      const existingSsrStyle = host.shadowRoot?.querySelector("style[data-demo-ssr-style]");
      const [
        { ProductDemo },
        { hydrateDemoWorkspaceAssets },
        { createRoot },
        { createElement, startTransition },
        { initKeyboardNavigation },
        demoCssModule,
      ] = await Promise.all([
        import("./ProductDemo"),
        import("./demoDesktopBridge"),
        import("react-dom/client"),
        import("react"),
        import("../../desktop/src/renderer/keyboardNavigation"),
        existingSsrStyle ? Promise.resolve(null) : import("./demo.css?inline"),
      ]);

      // Hydrate persisted browser images in the background so IndexedDB never
      // delays interactive mount.
      void hydrateDemoWorkspaceAssets();

      const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });

      if (demoCssModule) {
        const demoCss = demoCssModule.default;
        // Browsers ignore @property inside a shadow root, which leaves
        // Tailwind's borders and shadows without their initial values.
        // Registered on the page, they reach the shadow root too.
        if (!document.querySelector("style[data-demo-properties]")) {
          const properties = document.createElement("style");
          properties.dataset.demoProperties = "";
          properties.textContent = (demoCss.match(/@property\s[^{]+\{[^}]*\}/g) ?? []).join("\n");
          document.head.append(properties);
        }
        const style = document.createElement("style");
        style.dataset.demoSsrStyle = "";
        style.textContent = demoCss;
        const root = document.createElement("div");
        root.id = "root";
        root.style.height = "100%";
        shadow.replaceChildren(style, root);
      }

      // The calendar finds what a drag is over with document.elementFromPoint,
      // which stops at the shadow host. Look inside the demo for it.
      if (document.elementFromPoint && !("demoPoint" in host.dataset)) {
        host.dataset.demoPoint = "";
        const elementFromPoint = document.elementFromPoint.bind(document);
        document.elementFromPoint = (x, y) => {
          const hit = elementFromPoint(x, y);
          return hit === host ? (shadow.elementFromPoint(x, y) ?? hit) : hit;
        };
      }

      let root = shadow.getElementById("root");
      if (!root) {
        root = document.createElement("div");
        root.id = "root";
        root.style.height = "100%";
        shadow.append(root);
      }

      hydrated = true;
      removeEarlyListeners();
      const queued = pendingActions.splice(0, pendingActions.length);
      // The demo's focus shows only while the keyboard moves, as in the app.
      stopKeyboardNavigation = initKeyboardNavigation(root);
      reactRoot = createRoot(root, { onUncaughtError: failed });
      startTransition(() => {
        reactRoot?.render(createElement(ProductDemo, { initialActions: queued }));
      });
    } catch (error) {
      failed(error);
    }
  };

  // Warm the interactive demo on any real intent (hovering or focusing the
  // demo/job/shortcuts, clicking "Try the demo", or first scroll/pointer/key
  // movement on the page). Without SSR (dev mode or fallback browsers), mount
  // as soon as the demo nears the viewport.
  const warm = () => {
    void mount();
  };
  for (const el of [host, jobHost, tripActions]) {
    el?.addEventListener("pointerenter", warm, { once: true, passive: true });
    el?.addEventListener("focusin", warm, { once: true, passive: true });
    el?.addEventListener("touchstart", warm, { once: true, passive: true });
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href="#demo"]')) {
    link.addEventListener("click", warm, { once: true, passive: true });
    link.addEventListener("pointerenter", warm, { once: true, passive: true });
  }

  if (hasSsrShadow) {
    const onFirstIntent = () => {
      window.removeEventListener("pointerdown", onFirstIntent, true);
      window.removeEventListener("pointermove", onFirstIntent, true);
      window.removeEventListener("keydown", onFirstIntent, true);
      window.removeEventListener("touchstart", onFirstIntent, true);
      window.removeEventListener("scroll", onFirstIntent, true);
      warm();
    };
    window.addEventListener("pointerdown", onFirstIntent, { capture: true, passive: true });
    window.addEventListener("pointermove", onFirstIntent, { capture: true, passive: true });
    window.addEventListener("keydown", onFirstIntent, { capture: true, passive: true });
    window.addEventListener("touchstart", onFirstIntent, { capture: true, passive: true });
    window.addEventListener("scroll", onFirstIntent, { capture: true, passive: true });
  } else if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        warm();
      },
      { rootMargin: "180px" },
    );
    observer.observe(host);
  } else {
    warm();
  }
}
