import type { Root } from "react-dom/client";
import { installDemoEarlyCapture, type DemoPendingAction } from "./demoEarlyCapture";

const host = document.getElementById("desktop-demo");

if (host) {
  const nav = document.querySelector<HTMLElement>(".nav");
  if (nav) {
    new ResizeObserver(() =>
      host.style.setProperty("--dohc-page-covered-top", `${nav.offsetHeight}px`),
    ).observe(nav);
  }

  let mounted = false;
  let reactRoot: Root | undefined;
  let stopKeyboardNavigation: (() => void) | undefined;

  const jobHost = document.getElementById("demo-job");
  const tripActions = document.getElementById("trip-actions");
  const hasSsrShadow = Boolean(host.shadowRoot?.querySelector("style[data-demo-ssr-style]"));
  const early = installDemoEarlyCapture();

  const preloadForAction = (action: DemoPendingAction) => {
    if (action.kind === "open-tab") {
      if (action.path.startsWith("tab://app/")) {
        void import("./DemoAppFrame");
        const appRoot = decodeURIComponent(action.path.slice("tab://app/".length));
        void import("./demoAppBundles").then((m) => m.loadDemoAppBundle(appRoot).catch(() => {}));
      } else if (
        action.path.startsWith("tab://data-collection/") ||
        action.path.endsWith("/dataset.json")
      ) {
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
    } else if (action.kind === "open-quick-open") {
      void import("./DemoOverlays");
    }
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
    message.textContent = "The demo could not load.";
    const reloadButton = document.createElement("button");
    reloadButton.type = "button";
    reloadButton.textContent = "Reload page";
    reloadButton.addEventListener("click", () => {
      window.location.reload();
    });
    wrap.append(message, reloadButton);
    shadow.replaceChildren(style, wrap);
  };

  const failed = (error: unknown) => {
    console.error("Unable to load the interactive dohc demo", error);
    early.drainAndStop();
    queueMicrotask(() => {
      reactRoot?.unmount();
      reactRoot = undefined;
      stopKeyboardNavigation?.();
      stopKeyboardNavigation = undefined;
      mounted = false;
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

      // The demo's focus shows only while the keyboard moves, as in the app.
      stopKeyboardNavigation = initKeyboardNavigation(root);
      reactRoot = createRoot(root, { onUncaughtError: failed });
      // Keep early SSR listeners active until ProductDemo commits into #root,
      // so clicks arriving during startTransition are never dropped.
      startTransition(() => {
        reactRoot?.render(
          createElement(ProductDemo, {
            onHydrated: () => early.drainAndStop(),
          }),
        );
      });
    } catch (error) {
      failed(error);
    }
  };

  const warm = () => {
    void mount();
  };

  const alreadyQueued = early.attach((action) => {
    preloadForAction(action);
    warm();
  }, warm);
  if (alreadyQueued.length > 0) {
    for (const action of alreadyQueued) preloadForAction(action);
    warm();
  }

  // Returning visitors with saved local edits hydrate immediately so their
  // saved workspace replaces the seeded SSR shell without waiting for input.
  let hasSavedWorkspace = false;
  try {
    hasSavedWorkspace = localStorage.getItem("dohc-demo-workspace") !== null;
  } catch {
    // Storage is optional in privacy-restricted browsers.
  }

  for (const el of [host, jobHost, tripActions]) {
    el?.addEventListener("pointerenter", warm, { once: true, passive: true });
    el?.addEventListener("focusin", warm, { once: true, passive: true });
    el?.addEventListener("touchstart", warm, { once: true, passive: true });
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href="#demo"]')) {
    link.addEventListener("click", warm, { once: true, passive: true });
    link.addEventListener("pointerenter", warm, { once: true, passive: true });
  }

  if (hasSavedWorkspace) {
    warm();
  } else if (hasSsrShadow) {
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
