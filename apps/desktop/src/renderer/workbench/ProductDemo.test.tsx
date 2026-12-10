// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LinksConnectionsResult } from "../../../../../packages/workspace-contracts/src/links";
import { parseAutomationsFile } from "../../../../../packages/workspace-contracts/src/automations";
import { DEMO_APPS, demoAppDatasets } from "../../../../site/src/demoApps";
import { demoCollectionAt } from "../../../../site/src/demoCollection";
import { seedDemoChat } from "../../../../site/src/demoChat";
import { demoConnections } from "../../../../site/src/demoDesktopBridge";
import { DEMO_AUTOMATIONS, DEMO_AUTOMATION_FILES } from "../../../../site/src/demoWorkspace";

// jsdom has no IndexedDB, so the demo would warn that this browser cannot
// keep its images. Browsers the site supports have it.
vi.hoisted(() => {
  Object.defineProperty(window, "indexedDB", { configurable: true, value: {} });
});

vi.mock("../editor/MarkdownEditor", () => ({ MarkdownEditor: () => null }));
// The site's build bundles each demo app; this test only needs the frame.
vi.mock("../../../../site/src/demoAppBundles", () => ({
  loadDemoAppBundle: async () => ({ script: "", style: "" }),
}));

// Records each bridge method a view asks for that the demo bridge lacks. One
// proxy per bridge, since views key their stores by the bridge they read.
const missing = new Set<string>();
vi.hoisted(() => {
  let proxy: object | undefined;
  Object.defineProperty(window, "dohcDesktop", {
    configurable: true,
    set: (bridge: object | undefined) => {
      proxy =
        bridge &&
        new Proxy(bridge, {
          get(target, key) {
            if (typeof key === "string" && !(key in target))
              (globalThis as { demoMissing?: Set<string> }).demoMissing?.add(key);
            return Reflect.get(target, key);
          },
        });
    },
    get: () => proxy,
  });
});
(globalThis as { demoMissing?: Set<string> }).demoMissing = missing;

beforeEach(() => {
  localStorage.clear();
  // A desktop-width window: every query matches but the phone's.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query !== "(max-width: 720px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("writes its automations, app bindings, and Graph connections as dohc reads them", () => {
  const entries = DEMO_AUTOMATION_FILES.flatMap((file) => {
    const parsed = parseAutomationsFile(file.text);
    expect(parsed.status).toBe("read");
    return parsed.status === "read" ? parsed.entries : [];
  });
  expect(entries.map((entry) => entry.status)).toEqual(DEMO_AUTOMATIONS.map(() => "valid"));
  for (const [index, automation] of DEMO_AUTOMATIONS.entries()) {
    const entry = entries[index]!;
    expect(DEMO_AUTOMATION_FILES.find((file) => file.path === automation.path)).toBeTruthy();
    expect(entry.status === "valid" && entry.automation).toMatchObject({
      id: automation.id,
      name: automation.name,
      when: { kind: "field-changed", field: automation.field },
      do: [{ kind: "post", text: automation.post, group: automation.group }],
    });
  }
  for (const app of DEMO_APPS)
    for (const use of demoAppDatasets(app)) {
      const names = demoCollectionAt(use.datasetPath).description.operations.map((op) => op.name);
      expect(names).toEqual(expect.arrayContaining(use.operations));
    }
  expect(() => LinksConnectionsResult.parse(demoConnections(seedDemoChat(0)))).not.toThrow();
});
