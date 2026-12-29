export {};

const root = document.documentElement;
const themeToggle = document.querySelector<HTMLButtonElement>(".theme-toggle");

// How long a new theme takes to reach the far corner of the window.
const SPREAD_MS = 700;

let dark = root.dataset.theme === "dark";

function syncTheme() {
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) icon.href = dark ? "/favicon-dark.png" : "/favicon.png";
  if (!themeToggle) return;
  themeToggle.setAttribute("aria-pressed", String(dark));
  themeToggle.title = dark ? "Switch to light theme" : "Switch to dark theme";
  themeToggle.setAttribute("aria-label", themeToggle.title);
}

const showTheme = () => {
  root.dataset.theme = dark ? "dark" : "light";
};

// A page kept behind the Back button misses a theme change on the next one.
addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("dohc-theme");
  } catch {
    // Without storage, each page keeps its own theme.
  }
  if (!saved || (saved === "dark") === dark) return;
  dark = !dark;
  syncTheme();
  showTheme();
});

// When each wave left the button. Undefined while no theme is spreading.
let waves: number[] | undefined;

// The browser holds a picture of the old theme under the new one. Each wave is
// a circle cut into the new theme, and every second circle shows the old theme
// again. So any number of clicks can ripple out during one transition.
function spreadTheme(button: HTMLElement) {
  const { left, top, width, height } = button.getBoundingClientRect();
  const x = left + width / 2;
  const y = top + height / 2;
  const reach = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const sent = [performance.now()];
  waves = sent;
  const settle = () => {
    // A newer spread may have started since.
    if (waves !== sent) return;
    waves = undefined;
    root.style.cursor = "";
    showTheme();
  };
  if (button.matches(":hover")) root.style.cursor = "pointer";
  const transition = document.startViewTransition(showTheme);
  transition.finished.then(settle, settle);
  transition.ready.then(
    () => {
      // Taking the pictures delays every wave by the same amount.
      const delay = performance.now() - sent[0]!;
      const clip = root.animate(
        { clipPath: ["circle(0)", "circle(0)"] },
        {
          duration: 1000,
          iterations: Infinity,
          pseudoElement: "::view-transition-new(root)",
        },
      );
      const draw = () => {
        if (waves !== sent) return clip.cancel();
        const now = performance.now() - delay;
        const radii = sent.map((time) => Math.max(0, ((now - time) / SPREAD_MS) * reach));
        if (radii.at(-1)! >= reach) {
          settle();
          return clip.cancel();
        }
        // Two waves that have left the window cancel out.
        while (radii[1]! >= reach) {
          radii.splice(0, 2);
          sent.splice(0, 2);
        }
        const circles = radii.map(
          (r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`,
        );
        const shape = `path(evenodd, "${circles.join("")}")`;
        (clip.effect as KeyframeEffect).setKeyframes({ clipPath: [shape, shape] });
        requestAnimationFrame(draw);
      };
      draw();
    },
    // The browser skips the animation in a hidden tab. `settle` still runs.
    () => {},
  );
}

function toggleTheme(button: HTMLElement) {
  dark = !dark;
  try {
    localStorage.setItem("dohc-theme", dark ? "dark" : "light");
  } catch {
    // Privacy modes can disable storage; the visual and accessible state must
    // still follow the theme selected for this page view.
  }
  syncTheme();
  if (waves) waves.push(performance.now());
  else if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches)
    showTheme();
  else spreadTheme(button);
}

if (themeToggle) {
  themeToggle.addEventListener("click", () => toggleTheme(themeToggle));
  // While a theme spreads, the browser sends every click to the root element.
  const landsOnToggle = (event: MouseEvent) => {
    if (event.target !== root) return false;
    const { left, right, top, bottom } = themeToggle.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    return x >= left && x <= right && y >= top && y <= bottom;
  };
  document.addEventListener("click", (event) => {
    if (landsOnToggle(event)) toggleTheme(themeToggle);
  });
  // Pressing on the root would take the focus off the button.
  document.addEventListener("mousedown", (event) => {
    if (landsOnToggle(event)) event.preventDefault();
  });
}

syncTheme();

const nav = document.querySelector<HTMLElement>(".nav");
const menu = document.querySelector<HTMLButtonElement>(".menu-toggle");
if (nav && menu) {
  const expanded = () => menu.getAttribute("aria-expanded") === "true";
  const close = () => menu.setAttribute("aria-expanded", "false");
  menu.addEventListener("click", () => menu.setAttribute("aria-expanded", String(!expanded())));
  document.addEventListener("click", (event) => {
    if (event.target instanceof Node && !menu.contains(event.target)) close();
  });
  nav.addEventListener("focusout", (event) => {
    if (!(event.relatedTarget instanceof Node && nav.contains(event.relatedTarget))) close();
  });
  nav.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && expanded()) {
      close();
      menu.focus();
    }
  });
  const update = () => nav.classList.toggle("scrolled", window.scrollY > 16);
  window.addEventListener("scroll", update, { passive: true });
  // Reading the scroll position right away would lay out the page twice.
  requestAnimationFrame(update);
}

const guides = document.querySelector<HTMLButtonElement>(".guide-toggle");
if (guides) {
  const expanded = () => guides.getAttribute("aria-expanded") === "true";
  const close = () => guides.setAttribute("aria-expanded", "false");
  guides.addEventListener("click", () => guides.setAttribute("aria-expanded", String(!expanded())));
  guides.parentElement?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && expanded()) {
      close();
      guides.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (
      expanded() &&
      event.target instanceof Node &&
      !guides.contains(event.target) &&
      !nav?.contains(event.target)
    )
      close();
  });
}

// Chrome fetches pages ahead from the rules in the footer. Other browsers do it here,
// once the pointer or focus rests on a link or a finger touches it.
// Safari says it supports the rules, then ignores these, so ask about the result instead.
if (!("prerendering" in document)) {
  const fetched = new Set([location.pathname]);
  let resting = 0;
  const ahead = (event: Event) => {
    clearTimeout(resting);
    const link = event.target instanceof Element && event.target.closest("a");
    if (!link || link.origin !== location.origin || link.hasAttribute("download")) return;
    const path = link.pathname;
    if (fetched.has(path) || path.includes(".") || path === "/discord") return;
    resting = window.setTimeout(
      () => {
        fetched.add(path);
        // The server varies pages by this header, so it has to match a real visit's.
        const accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
        // Reading the page to its end lets the browser keep it.
        fetch(path, { headers: { accept } })
          .then((response) => response.text())
          .catch(() => {});
        // By then the copy is too old to open.
        setTimeout(() => fetched.delete(path), 10_000);
      },
      event.type === "touchstart" ? 0 : 60,
    );
  };
  for (const sign of ["pointerover", "touchstart", "focusin"])
    document.addEventListener(sign, ahead, { passive: true });
}

const dialog = document.querySelector<HTMLDialogElement>(".doc-search");
if (dialog) void import("./guides").then(({ setupGuides }) => setupGuides(dialog));

const seed = document.querySelector("#canvas-seed");
const shell = document.querySelector<HTMLElement>(".cx");
if (seed && shell)
  void import("./canvas/canvas").then(({ startCanvas }) =>
    startCanvas(shell, JSON.parse(seed.textContent!)),
  );
