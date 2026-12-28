export {};

const root = document.documentElement;
const themeToggle = document.querySelector<HTMLButtonElement>(".theme-toggle");

function syncTheme() {
  const dark = root.dataset.theme === "dark";
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) icon.href = dark ? "/favicon-dark.png" : "/favicon.png";
  if (!themeToggle) return;
  themeToggle.setAttribute("aria-pressed", String(dark));
  themeToggle.title = dark ? "Switch to light theme" : "Switch to dark theme";
  themeToggle.setAttribute("aria-label", themeToggle.title);
}

themeToggle?.addEventListener("click", () => {
  const next = root.dataset.theme === "dark" ? "light" : "dark";
  try {
    localStorage.setItem("dohc-theme", next);
  } catch {
    // Privacy modes can disable storage; the visual and accessible state must
    // still follow the theme selected for this page view.
  }
  const change = () => {
    root.dataset.theme = next;
    syncTheme();
  };
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches)
    return change();
  const { left, top, width, height } = themeToggle.getBoundingClientRect();
  root.style.setProperty("--sun", `${left + width / 2}px ${top + height / 2}px`);
  document.startViewTransition(change);
});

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

const dialog = document.querySelector<HTMLDialogElement>(".doc-search");
if (dialog) void import("./guides").then(({ setupGuides }) => setupGuides(dialog));

const seed = document.querySelector("#canvas-seed");
const shell = document.querySelector<HTMLElement>(".cx");
if (seed && shell)
  void import("./canvas/canvas").then(({ startCanvas }) =>
    startCanvas(shell, JSON.parse(seed.textContent!)),
  );
