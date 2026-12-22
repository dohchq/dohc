// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NamedApp from "./NamedApp";
import { jsonResponse, settle, setControlValue } from "./testing";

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

it("keeps the invitation out of account links and rechecks without launching the app", async () => {
  let signedIn = false;
  const fetch = account(
    () => signedIn,
    (path) => {
      throw Error(path);
    },
  );
  vi.stubGlobal("fetch", fetch);
  await render();
  for (const path of ["/account/sign-in", "/account/forgot-password"]) {
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${path}"]`);
    expect(link?.target).toBe("_blank");
    expect(link?.relList.contains("noopener")).toBe(true);
    expect(link?.relList.contains("noreferrer")).toBe(true);
  }
  await click("Continue");
  expect(container.querySelector('[role="status"]')?.textContent).toContain("this browser");
  signedIn = true;
  await click("Continue");
  expect(button("Open app")?.disabled).toBe(false);
  expect(container.textContent).toContain("Trip planner");
  expect(submitted).toHaveLength(0);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/account/session",
    "/api/account/session",
    "/api/account/session",
    "/api/apps/summary",
  ]);
  expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toEqual(target);
});

it("keeps password recovery in a separate tab when account setup is required", async () => {
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    account(
      () => false,
      () => response.promise,
    ),
  );
  await render();
  await fillSignIn();
  await act(async () => button("Sign in")!.click());
  expect(button("Continue")?.disabled).toBe(true);
  await act(async () =>
    response.resolve(jsonResponse({ ok: false, code: "EMAIL_NOT_VERIFIED" }, 403)),
  );
  await settle(ready);
  const reset = container.querySelector<HTMLAnchorElement>('[role="alert"] a');
  expect(reset?.getAttribute("href")).toBe("/account/forgot-password");
  expect(reset?.target).toBe("_blank");
  expect(reset?.relList.contains("noreferrer")).toBe(true);
});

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
  await settle(() => submitted.length === 1);
  expect(container.textContent).toContain("Alice");
  expect(container.textContent).toContain("Trip planner");
  expect(container.textContent).toContain("Shared by Ana (ana@example.test)");
  expect(container.textContent).toContain("Comment access");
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

it("shows the sign-in form when the session ended before the app opened", async () => {
  let signedIn = true;
  vi.stubGlobal(
    "fetch",
    account(
      () => signedIn,
      () => jsonResponse({ ok: false }, 404),
    ),
  );
  await render();
  signedIn = false;
  await click("Open app");
  await settle(() => Boolean(container.querySelector('[role="alert"]')));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Your session ended. Sign in again.",
  );
  expect(container.querySelector('input[name="password"]')).not.toBeNull();
  for (const shown of ["Alice", "Trip planner", "Ana"])
    expect(container.textContent).not.toContain(shown);
});

it("asks for access only when the refused account is still signed in", async () => {
  vi.stubGlobal(
    "fetch",
    account(
      () => true,
      () => jsonResponse({ ok: false }, 404),
    ),
  );
  await render();
  await click("Open app");
  await settle(() => Boolean(container.querySelector('[role="alert"]')));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Ask the owner to share it with you.",
  );
  expect(button("Open app")?.disabled).toBe(false);
});

it("says the account check failed when a refused launch cannot be explained", async () => {
  let reachable = true;
  const answer = account(
    () => true,
    () => {
      reachable = false;
      return jsonResponse({ ok: false }, 404);
    },
  );
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    !reachable && String(input) === "/api/account/session"
      ? jsonResponse({ ok: false }, 503)
      : answer(input, init),
  );
  await render();
  await click("Open app");
  await settle(() => Boolean(container.querySelector('[role="alert"]')));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "dohc could not check your account. Try again.",
  );
});
