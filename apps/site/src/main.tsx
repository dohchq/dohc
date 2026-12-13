import type { Root } from "react-dom/client";

const host = document.getElementById("desktop-demo");

if (host) {
  const nav = document.querySelector<HTMLElement>(".nav");
  if (nav) {
    new ResizeObserver(() =>
      host.style.setProperty("--dohc-page-covered-top", `${nav.offsetHeight}px`),
    ).observe(nav);
  }
  let mounted = false;
  const status = host.querySelector<HTMLElement>("[data-demo-status]");
  const retry = host.querySelector<HTMLButtonElement>("[data-demo-retry]");
  let reactRoot: Root | undefined;
  let stopKeyboardNavigation: (() => void) | undefined;
  const failed = (error: unknown) => {
    console.error("Unable to load the interactive dohc demo", error);
    queueMicrotask(() => {
      reactRoot?.unmount();
      reactRoot = undefined;
      stopKeyboardNavigation?.();
      stopKeyboardNavigation = undefined;
      host.shadowRoot?.replaceChildren(document.createElement("slot"));
      mounted = false;
      if (status) status.textContent = "The demo could not load. Try again.";
      if (retry) retry.hidden = false;
    });
  };
  const mount = async () => {
    if (mounted) return;
    mounted = true;
    if (status) status.textContent = "Loading workspace…";
    if (retry) retry.hidden = true;
    try {
      const [
        ,
        ,
        ,
        { ProductDemo },
        { default: demoCss },
        { hydrateDemoWorkspaceAssets },
        { createRoot },
        { createElement },
        { initKeyboardNavigation },
        { style: editorCss },
      ] = await Promise.all([
        import("@fontsource-variable/inter/index.css"),
        import("@fontsource/ibm-plex-mono/400.css"),
        import("@fontsource/ibm-plex-mono/500.css"),
        import("./ProductDemo"),
        import("./demo.css?inline"),
        import("./demoDesktopBridge"),
        import("react-dom/client"),
        import("react"),
        import("../../desktop/src/renderer/keyboardNavigation"),
        // TipTap adds these to the page's head, which the shadow root doesn't see.
        import("../../desktop/node_modules/@tiptap/core/src/style"),
      ]);
      await hydrateDemoWorkspaceAssets();
      // Browsers ignore @property inside a shadow root, which leaves
      // Tailwind's borders and shadows without their initial values.
      // Registered on the page, they reach the shadow root too.
      if (!document.querySelector("style[data-demo-properties]")) {
        const properties = document.createElement("style");
        properties.dataset.demoProperties = "";
        properties.textContent = (demoCss.match(/@property\s[^{]+\{[^}]*\}/g) ?? []).join("\n");
        document.head.append(properties);
      }
      const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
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
      const style = document.createElement("style");
      style.textContent = demoCss + editorCss;
      const root = document.createElement("div");
      root.id = "root";
      root.style.height = "100%";
      shadow.replaceChildren(style, root);
      // The demo's focus shows only while the keyboard moves, as in the app.
      stopKeyboardNavigation = initKeyboardNavigation(root);
      reactRoot = createRoot(root, { onUncaughtError: failed });
      reactRoot.render(createElement(ProductDemo));
    } catch (error) {
      failed(error);
    }
  };
  retry?.addEventListener("click", () => {
    void mount();
  });

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void mount();
      },
      { rootMargin: "180px" },
    );
    observer.observe(host);
  } else {
    void mount();
  }
}
