import type { RenderedPage } from "../pages";

type Index = RenderedPage["search"];

/** Drawing hundreds of results at once makes typing lag. Scrolling draws the next ones. */
const RESULTS_AT_ONCE = 40;

function queryTerms(query: string) {
  const words = query
    .toLowerCase()
    .replace(/[?!.]+$/, "")
    .trim()
    .split(/\s+/);
  const terms = words.filter((word) => !/^(?:how|do|i|can|a|an|the|to|my|in|is|where)$/.test(word));
  return terms.length ? terms : words;
}

export function matches(index: Index, query: string) {
  const terms = queryTerms(query);
  const phrase = terms.join(" ");
  const scored = [];
  for (const row of index) {
    const heading = row.title.toLowerCase();
    const text = row.text.toLowerCase();
    const page = row.page.toLowerCase();
    if (
      !terms.every((word) => heading.includes(word) || text.includes(word) || page.includes(word))
    )
      continue;
    const headingHits = terms.filter((word) => heading.includes(word)).length;
    const score =
      (heading === phrase ? 20 : 0) +
      (heading.startsWith(terms[0]!) ? 3 : 0) +
      5 * headingHits +
      (text.includes(phrase) ? 2 : 0) +
      (page === phrase ? 4 : 0);
    scored.push({ row, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.row);
}

// Show the words that matched, even halfway down a long reference section.
function excerpt(text: string, terms: string[]) {
  const node = document.createElement("small");
  const lower = text.toLowerCase();
  const phrase = terms.join(" ");
  const hit = [phrase, ...terms].find((term) => lower.includes(term));
  if (!hit) {
    node.textContent = text.length > 140 ? text.slice(0, 137) + "…" : text;
    return node;
  }
  const at = lower.indexOf(hit);
  const start = at > 55 ? at - 45 : 0;
  const end = Math.max(start + 145, at + hit.length);
  const mark = document.createElement("mark");
  mark.textContent = text.slice(at, at + hit.length);
  node.append(
    (start ? "…" : "") + text.slice(start, at),
    mark,
    text.slice(at + hit.length, end),
    end < text.length ? "…" : "",
  );
  return node;
}

function setupTrip(root: HTMLElement) {
  const boxes = root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  root.querySelector("fieldset")!.disabled = false;
  const progress = root.querySelector("progress")!;
  const count = root.querySelector("output b")!;
  function update() {
    const paid = Array.from(boxes).filter((box) => box.checked).length;
    count.textContent = `${paid} of ${boxes.length}`;
    progress.value = paid;
  }
  root.addEventListener("change", update);
  window.addEventListener("pageshow", update);
  update();
}

function setupPrompts(root: HTMLElement) {
  const links = Array.from(root.querySelectorAll<HTMLAnchorElement>(":scope > nav a"));
  const panels = Array.from(root.querySelectorAll<HTMLElement>(":scope > div > section"));
  function open(id: string) {
    for (const panel of panels) {
      if (panel.id === id) panel.removeAttribute("hidden");
      else panel.setAttribute("hidden", "until-found");
    }
    for (const link of links) {
      if (link.hash === `#${id}`) {
        link.setAttribute("aria-current", "true");
        // Phones scroll the list sideways.
        const list = link.parentElement!;
        const edge = link.offsetLeft - list.offsetLeft;
        if (edge < list.scrollLeft || edge + link.offsetWidth > list.scrollLeft + list.clientWidth)
          list.scrollLeft = edge - 20;
      } else link.removeAttribute("aria-current");
    }
  }
  for (const link of links)
    link.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      history.replaceState(history.state, "", link.hash);
      open(link.hash.slice(1));
      // The list stays in view while you read a long prompt. Start the next one at its top.
      const header = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
      if (root.getBoundingClientRect().top < header) root.scrollIntoView({ behavior: "instant" });
    });
  // Find in page can match a prompt that isn't showing.
  for (const panel of panels) panel.addEventListener("beforematch", () => open(panel.id));
  for (const more of root.querySelectorAll<HTMLButtonElement>(".prompt-more")) {
    const prompt = more.parentElement!;
    const text = prompt.querySelector("pre code")!;
    const expand = (on: boolean) => {
      more.setAttribute("aria-expanded", String(on));
      prompt.classList.toggle("short", !on);
      more.textContent = on ? "Show less" : "Show full prompt";
      text.scrollTop = 0;
    };
    more.addEventListener("click", () => {
      const on = more.getAttribute("aria-expanded") === "false";
      expand(on);
      if (!on && prompt.getBoundingClientRect().top < 0) prompt.scrollIntoView();
    });
    // Find in page and text selection scroll to words that are cut off.
    text.addEventListener("scroll", () => {
      if (text.scrollTop) expand(true);
    });
  }
  function follow() {
    const panel = panels.find(({ id }) => `#${id}` === location.hash);
    if (!panel) return;
    open(panel.id);
    panel.scrollIntoView();
  }
  window.addEventListener("hashchange", follow);
  follow();
}

export function setupGuides(dialog: HTMLDialogElement) {
  const input = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
  const scope = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const results = dialog.querySelector("nav")!;
  const status = dialog.querySelector("p")!;
  const trip = document.querySelector<HTMLElement>(".trip-exercise");
  if (trip) setupTrip(trip);
  const prompts = document.querySelector<HTMLElement>(".prompts");
  if (prompts) setupPrompts(prompts);

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy-page]")) {
    button.addEventListener("click", async () => {
      try {
        const response = await fetch(button.dataset.copyPage!);
        if (!response.ok) throw new Error();
        await navigator.clipboard.writeText(await response.text());
        button.textContent = "Copied";
      } catch {
        button.textContent = "Use View Markdown";
      }
      button.addEventListener(
        "blur",
        () => {
          button.textContent = "Copy Markdown";
        },
        { once: true },
      );
    });
  }

  let index: Index | undefined;
  let loading: Promise<Index> | undefined;
  const load = () =>
    (loading ??= fetch("/guide-index.json")
      .then((response) => {
        if (!response.ok) throw new Error();
        return response.json() as Promise<Index>;
      })
      .catch((error: unknown) => {
        // Opening search again tries again.
        loading = undefined;
        throw error;
      }));
  let terms: string[] = [];
  let rest: Index = [];
  function drawMore() {
    const links = document.createDocumentFragment();
    for (const row of rest.splice(0, RESULTS_AT_ONCE)) {
      const link = document.createElement("a");
      link.href = row.url;
      const where = document.createElement("span");
      where.textContent = row.url.includes("#")
        ? row.page
        : row.url.startsWith("/examples")
          ? "Examples"
          : "Docs";
      link.append(where, row.title);
      if (terms.length && row.text) link.append(excerpt(row.text, terms));
      links.append(link);
    }
    results.append(links);
  }
  results.addEventListener("scroll", () => {
    if (results.scrollHeight - results.scrollTop - results.clientHeight < 600) drawMore();
  });
  function update() {
    if (!index) return;
    const query = input.value.trim();
    terms = query ? queryTerms(query) : [];
    const candidates = scope.checked
      ? index.filter((row) => row.url.split("#")[0] === scope.value)
      : index;
    const found = query
      ? matches(candidates, query)
      : scope.checked
        ? candidates
        : index.filter((item) => !item.url.includes("#"));
    results.replaceChildren();
    status.textContent = query
      ? found.length
        ? `${found.length} ${found.length === 1 ? "result" : "results"}`
        : "No matches. Try a different word."
      : scope.checked
        ? "Sections on this page"
        : "Docs and examples";
    rest = [...found];
    drawMore();
    results.scrollTop = 0;
  }
  async function open() {
    dialog.showModal();
    input.focus();
    input.select();
    if (index) {
      update();
      return;
    }
    status.textContent = "Loading docs…";
    try {
      index = await load();
      update();
    } catch {
      status.textContent = "Search couldn't load. Close and reopen to try again.";
    }
  }
  const button = document.querySelector(".find-guide")!;
  button.addEventListener("click", open);
  // Most people point at the button first, which is long enough to load the index.
  for (const sign of ["pointerenter", "focus"])
    button.addEventListener(sign, () => void load().catch(() => {}), { once: true });
  dialog.querySelector("button")!.addEventListener("click", () => dialog.close());
  results.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a")) dialog.close();
  });
  input.addEventListener("input", update);
  scope.addEventListener("change", update);
  document.addEventListener("keydown", (e) => {
    if (
      e.target instanceof HTMLElement &&
      (e.target.isContentEditable ||
        e.target.matches('textarea, input:not([type="checkbox"]), select'))
    )
      return;
    const shortcut =
      (e.key === "/" && !e.metaKey && !e.ctrlKey) ||
      (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey));
    if (!dialog.open && shortcut && !e.altKey) {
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
    if (e.key === "Enter" && current === input && !e.isComposing) {
      e.preventDefault();
      results.querySelector("a")?.click();
    }
    if (!["ArrowDown", "ArrowUp"].includes(e.key) || !(current instanceof HTMLElement)) return;
    e.preventDefault();
    const items: HTMLElement[] = [input, ...Array.from(results.querySelectorAll("a"))];
    if (!items.includes(current)) return;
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
      const current = links[active];
      if (current) {
        current.setAttribute("aria-current", "location");
        const pane = details.parentElement!;
        if (!narrow.matches && details.open) {
          const linkRect = current.getBoundingClientRect();
          const box = pane.getBoundingClientRect();
          if (linkRect.bottom > box.bottom) pane.scrollTop += linkRect.bottom - box.bottom;
          else if (linkRect.top < box.top) pane.scrollTop -= box.top - linkRect.top;
        }
      }
    };
    window.addEventListener("scroll", updateSection, { passive: true });
    updateSection();
  }

  for (const block of document.querySelectorAll(".doc-prose pre")) {
    const code = block.querySelector("code");
    const copyButton = block.previousElementSibling?.classList.contains("code-bar")
      ? block.previousElementSibling.querySelector("button")
      : null;
    if (!code || !copyButton) continue;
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
