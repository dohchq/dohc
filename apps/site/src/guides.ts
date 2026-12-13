import type { RenderedPage } from "../pages";

type Index = RenderedPage["search"];

export function matches(index: Index, query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  const scored = [];
  for (const row of index) {
    const heading = row.title.toLowerCase();
    const text = row.text.toLowerCase();
    if (
      !terms.every(
        (word) =>
          heading.includes(word) || text.includes(word) || row.page.toLowerCase().includes(word),
      )
    )
      continue;
    const score =
      terms.filter((word) => heading.includes(word)).length +
      Number(heading === query.trim().toLowerCase()) * 2;
    scored.push({ row, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.row);
}

export function setupGuides(dialog: HTMLDialogElement) {
  const input = dialog.querySelector("input")!;
  const results = dialog.querySelector("nav")!;
  const status = dialog.querySelector("p")!;
  let index: Index | undefined;
  function update() {
    if (!index) return;
    const query = input.value.trim();
    const found = query ? matches(index, query) : index.filter((item) => !item.url.includes("#"));
    results.replaceChildren();
    status.textContent = query
      ? found.length
        ? `${found.length} ${found.length === 1 ? "result" : "results"}`
        : "No matches. Try a different word."
      : "Docs and examples";
    for (const row of found) {
      const link = document.createElement("a");
      link.href = row.url;
      const where = document.createElement("span");
      where.textContent = row.url.includes("#")
        ? row.page
        : row.url.startsWith("/examples")
          ? "Examples"
          : "Docs";
      link.append(where, row.title);
      results.append(link);
    }
    results.scrollTop = 0;
  }
  async function open() {
    dialog.showModal();
    input.focus();
    input.select();
    if (index) return;
    status.textContent = "Loading docs…";
    try {
      const response = await fetch("/guide-index.json");
      if (!response.ok) throw new Error();
      index = await response.json();
      update();
    } catch {
      status.textContent = "Search couldn't load. Close and reopen to try again.";
    }
  }
  document.querySelector(".find-guide")!.addEventListener("click", open);
  dialog.querySelector("button")!.addEventListener("click", () => dialog.close());
  results.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a")) dialog.close();
  });
  input.addEventListener("input", update);
  document.addEventListener("keydown", (e) => {
    if (!dialog.open && e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      void open();
    }
  });
  dialog.addEventListener("keydown", (e) => {
    const current = document.activeElement;
    if (e.key === "Escape") {
      e.preventDefault();
      dialog.close();
      return;
    }
    if (e.key === "Enter" && current === input) results.querySelector("a")?.click();
    if (!["ArrowDown", "ArrowUp"].includes(e.key) || !(current instanceof HTMLElement)) return;
    e.preventDefault();
    const items: HTMLElement[] = [input, ...Array.from(results.querySelectorAll("a"))];
    items[items.indexOf(current) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  });

  const details = document.querySelector<HTMLDetailsElement>(".doc-outline details");
  if (details) {
    const narrow = matchMedia("(max-width: 1100px)");
    const orient = () => {
      details.open = !narrow.matches;
    };
    orient();
    narrow.addEventListener("change", orient);
    const links = Array.from(details.querySelectorAll("a"));
    const headings = links.map((link) =>
      document.getElementById(decodeURIComponent(link.hash.slice(1)))!,
    );
    let active = -1;
    const updateSection = () => {
      const top = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) + 24;
      const next = headings.findLastIndex((h) => h.getBoundingClientRect().top <= top);
      if (active === next) return;
      links[active]?.removeAttribute("aria-current");
      active = next;
      links[active]?.setAttribute("aria-current", "location");
    };
    window.addEventListener("scroll", updateSection, { passive: true });
    updateSection();
  }

  for (const block of document.querySelectorAll(".doc-prose pre")) {
    const code = block.querySelector("code");
    if (!code) continue;
    let button = block.previousElementSibling?.classList.contains("code-bar")
      ? block.previousElementSibling.querySelector("button")
      : null;
    if (!button) {
      const bar = document.createElement("div");
      bar.className = "code-bar";
      button = document.createElement("button");
      button.type = "button";
      button.textContent = "Copy";
      button.setAttribute("aria-live", "polite");
      bar.append(code.className.replace("language-", "") || "text", button);
      block.before(bar);
    }
    const copyButton = button;
    copyButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent ?? "");
        copyButton.textContent = "Copied";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        copyButton.textContent = "Selected. Copy manually";
      }
      copyButton.addEventListener(
        "blur",
        () => {
          copyButton.textContent = "Copy";
        },
        { once: true },
      );
    });
  }
}
