// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NamedApp from "./NamedApp";
import { heldJsonResponse, jsonResponse, settle, setControlValue } from "./testing";

const publicationId = "a".repeat(64),
  target = { workspaceId: "ws_1", publicationId };
const launch = () => ({
  action: `https://${"b".repeat(48)}.apps.example/bootstrap`,
  handoff: "c".repeat(43),
});
let container: HTMLDivElement, root: Root, submitted: { action: string; fields: string[] }[];
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  submitted = [];
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
    this: HTMLFormElement,
  ) {
    submitted.push({
      action: this.action,
      fields: [...this.elements].map(
        (element) => `${(element as HTMLInputElement).name}=${(element as HTMLInputElement).value}`,
      ),
    });
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const ready = () => !/Checking your account|Signing out/.test(container.textContent ?? "");
async function render(current: typeof target | null = target) {
  await act(async () => root.render(<NamedApp target={current} />));
  await settle(ready);
}
const button = (text: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === text);
async function click(text: string) {
  const control = button(text);
  expect(control).toBeDefined();
  await act(async () => control!.click());
  await settle(ready);
}
async function fillSignIn() {
  await act(async () => {
    setControlValue(container.querySelector('input[name="email"]')!, "alice@example.test");
    setControlValue(container.querySelector('input[name="password"]')!, "secret");
  });
}
function account(
  signedIn: () => boolean,
  rest: (path: string, init?: RequestInit) => Response | Promise<Response>,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/apps/summary")
      return jsonResponse({
        subjectName: "Trip planner",
        sharerName: "Ana (ana@example.test)",
        access: "comment",
      });
    if (path === "/api/account/session")
      return jsonResponse({ user: signedIn() ? { id: "alice", name: "Alice" } : null });
    return rest(path, init);
  });
}

it("signs in, launches with only the workspace and publication ids, and submits the handoff to the approved origin", async () => {
  let signedIn = false;
  const fetch = account(
    () => signedIn,
    (path, init) => {
      if (path === "/api/account/sign-in") {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: "alice@example.test",
          password: "secret",
        });
        signedIn = true;
        return jsonResponse({ ok: true });
      }
      if (path === "/api/apps/launch") {
        expect(JSON.parse(String(init?.body))).toEqual(target);
        return jsonResponse(launch());
      }
      throw Error(path);
    },
  );
  vi.stubGlobal("fetch", fetch);
  await render();
  expect(container.textContent).toContain("Sign in to open this app");
  expect(button("Open app")).toBeUndefined();
  await fillSignIn();
  await click("Sign in");
  expect(container.textContent).toContain("Alice");
  expect(container.textContent).toContain("external services");
  expect(container.textContent).toContain("Trip planner");
  expect(container.textContent).toContain("Shared by Ana (ana@example.test)");
  expect(container.textContent).toContain("Comment access");
  await click("Open app");
  await settle(() => submitted.length === 1);
  expect(submitted[0]).toEqual({
    action: `https://${"b".repeat(48)}.apps.example/bootstrap`,
    fields: [`handoff=${"c".repeat(43)}`],
  });
  expect(button("Opening app")?.disabled).toBe(true);
  expect(fetch.mock.calls.every(([, init]) => init?.credentials === "same-origin")).toBe(true);
  const bodies = fetch.mock.calls
    .filter(([input]) => String(input) === "/api/apps/launch")
    .map(([, init]) => Object.keys(JSON.parse(String(init?.body)) as object).sort());
  expect(bodies).toEqual([["publicationId", "workspaceId"]]);
});

it("refuses a launch response whose destination is not an approved https bootstrap", async () => {
  vi.stubGlobal(
    "fetch",
    account(
      () => true,
      () =>
        jsonResponse({ ...launch(), action: `http://${"b".repeat(48)}.apps.example/bootstrap` }),
    ),
  );
  await render();
  await click("Open app");
  await settle(() => Boolean(container.querySelector('[role="alert"]')));
  expect(submitted).toHaveLength(0);
  expect(button("Open app")?.disabled).toBe(false);
});

it("drops a launch issued for a previous route after the target changes", async () => {
  const held = heldJsonResponse(200);
  let launches = 0;
  vi.stubGlobal(
    "fetch",
    account(
      () => true,
      () => (launches++ === 0 ? held.response : jsonResponse(launch())),
    ),
  );
  await render();
  await click("Open app");
  await settle(held.bodyStarted);
  await render({ workspaceId: "ws_2", publicationId });
  await act(async () => held.release(launch()));
  await settle(ready);
  expect(submitted).toHaveLength(0);
  expect(button("Open app")?.disabled).toBe(false);
});

it("asks a viewer to review a Member app's reach and source, then opens it once they allow it", async () => {
  const review = {
    authorityRevision: 2,
    consent: "changed",
    scopeDigest: "d".repeat(64),
    collections: [
      {
        name: "Registrations",
        access: "edit",
        operations: [
          { name: "read", readOnly: true },
          { name: "edit", readOnly: false },
        ],
      },
    ],
    source: [
      { path: "app/index.ts", sha256: "e".repeat(64), byteLength: 12 },
      { path: "app/data.json", sha256: "f".repeat(64), byteLength: 300 * 1024 },
    ],
  };
  const sent: Array<[string, unknown]> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (init?.body) sent.push([path, JSON.parse(String(init.body))]);
      if (path === "/api/account/session")
        return jsonResponse({ user: { id: "ben", name: "Ben" } });
      if (path === "/api/apps/summary")
        return jsonResponse({
          subjectName: "tracker",
          sharerName: "Ana",
          access: "member",
          review,
        });
      if (path === "/api/apps/source") return jsonResponse({ text: "export const x = 1;" });
      if (path === "/api/apps/consent") return jsonResponse({ consent: "current" });
      if (path === "/api/apps/launch") return jsonResponse(launch());
      throw Error(path);
    }),
  );
  await render();
  expect(container.textContent).toContain("This app changed");
  expect(container.textContent).toContain("Made by Ana");
  expect(container.textContent).not.toContain("Member access");
  expect(container.textContent).toContain("edit (changes data)");
  expect(button("Open app")).toBeUndefined();
  expect(container.querySelectorAll(".member-review li button")).toHaveLength(1);
  await click("View");
  expect(container.querySelector(".member-review pre")?.textContent).toBe("export const x = 1;");
  await click("Allow and open");
  await settle(() => submitted.length === 1);
  expect(sent.filter(([path]) => path !== "/api/apps/summary")).toEqual([
    ["/api/apps/source", { ...target, sha256: "e".repeat(64), authorityRevision: 2 }],
    ["/api/apps/consent", { ...target, scopeDigest: "d".repeat(64) }],
    ["/api/apps/launch", target],
  ]);
});
it("brings back the review when a Member app changed after the viewer allowed it", async () => {
  let consent = "current";
  const review = () => ({
    authorityRevision: 3,
    consent,
    scopeDigest: "d".repeat(64),
    collections: [],
    source: [],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/account/session")
        return jsonResponse({ user: { id: "ben", name: "Ben" } });
      if (path === "/api/apps/summary")
        return jsonResponse({
          subjectName: "tracker",
          sharerName: "Ana",
          access: "member",
          review: review(),
        });
      if (path === "/api/apps/launch") {
        consent = "changed";
        return jsonResponse({ ok: false, error: "not found" }, 404);
      }
      throw Error(path);
    }),
  );
  await render();
  await click("Open app");
  expect(container.textContent).toContain("This app changed");
  expect(button("Allow and open")).toBeDefined();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
