// @vitest-environment jsdom
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderAllGeneratedPages } from "../pages";
import { DemoJob } from "./DemoJob";
import { GUESTS, demoFieldId } from "./demoCollection";
import type { DemoState } from "./demoStore";

const planner = { tab: "site:trip-planner", name: "Trip planner" };
const guests = { tab: "collection:guests", name: "Guests" };

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function withPriyaPaid(state: DemoState, paid: boolean): DemoState {
  const name = demoFieldId(GUESTS, "Name");
  const field = demoFieldId(GUESTS, "Paid");
  return {
    ...state,
    records: {
      ...state.records,
      [GUESTS.path]: state.records[GUESTS.path]!.map((record) =>
        record.values[name] === "Priya"
          ? { ...record, values: { ...record.values, [field]: paid } }
          : record,
      ),
    },
  };
}

const text = (selector: string) => host.querySelector(selector)?.textContent ?? "";
const current = () => host.querySelector("[aria-current=step]")?.textContent;

it("moves from the visitor's tick to the other view and History, then offers real next steps", async () => {
  const { getDemoState } = await import("./demoStore");
  const seeded = getDemoState();
  const onOpenTab = vi.fn();
  const onOpenHistory = vi.fn();
  const show = (state: DemoState, activeTab: string, historyOpen = false) =>
    act(() =>
      root.render(
        <DemoJob
          state={state}
          activeTab={activeTab}
          historyOpen={historyOpen}
          planner={planner}
          guests={guests}
          savedOnlyInTab={false}
          disabled={false}
          onOpenTab={onOpenTab}
          onOpenHistory={onOpenHistory}
          onOpenChannel={() => undefined}
        />,
      ),
    );

  show(seeded, "Trip plan.md");
  expect(text(".job-stamp")).toBe("PriyaNot paid");
  expect(current()).toBe("Open planner");
  expect(text(".job-note")).toContain("are pretend");
  act(() => host.querySelector<HTMLButtonElement>("[aria-current=step]")!.click());
  expect(onOpenTab).toHaveBeenCalledWith(planner.tab);

  const paid = withPriyaPaid(seeded, true);
  show(paid, planner.tab);
  expect(text(".job-stamp")).toBe("PriyaPaid");
  expect(current()).toBe("Check Guests");
  expect(text("[role=status]")).toBe("Open planner: done.");

  show(paid, guests.tab);
  expect(current()).toBe("Find it in History");
  act(() => host.querySelector<HTMLButtonElement>("[aria-current=step]")!.click());
  expect(onOpenHistory).toHaveBeenCalled();

  show(paid, guests.tab, true);
  expect(text("[role=status]")).toBe("Job done.");
  const links = [...host.querySelectorAll<HTMLAnchorElement>(".job-next a")].map((link) =>
    link.getAttribute("href")!,
  );
  expect(links).toHaveLength(3);
  const pages = renderAllGeneratedPages(resolve(import.meta.dirname, "../../.."), {
    headTags: "",
  });
  for (const href of links) {
    const [route, fragment] = href.split("#");
    const page = pages.find((each) => each.def.route === route);
    expect(page, href).toBeDefined();
    if (fragment) expect(page!.headingIds.has(fragment), href).toBe(true);
  }

  // Taking the tick back starts the job over.
  show(withPriyaPaid(paid, false), guests.tab, true);
  expect(current()).toBe("Open planner");
});
