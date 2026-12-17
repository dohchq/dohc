// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import JoinApp, { takeJoinToken } from "./JoinApp";
import { jsonResponse, settle } from "./testing";

const TOKEN = "invite_token_0123456789";
const PREVIEW = {
  workspaceName: "Community",
  ownerName: "Ana",
  alreadyMember: false,
  grantId: null,
};
const JOINED = {
  workspaceId: "ws-1",
  shareId: "share-1",
  workspaceName: "Community",
  grantId: "grant-1",
};
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  sessionStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

type Handler = (body: unknown) => Response | Promise<Response>;
function server(routes: Record<string, Handler>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const handler = routes[String(input)];
    if (!handler) throw Error(`unexpected ${String(input)}`);
    return handler(init?.body ? JSON.parse(String(init.body)) : undefined);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
/** A response the test sends when it chooses. */
const signedIn = () => jsonResponse({ user: { id: "user-sam", name: "Sam" } });
const text = () => container.textContent ?? "";
const heading = () => container.querySelector("h1");
const paths = (fetch: ReturnType<typeof server>) => fetch.mock.calls.map(([path]) => String(path));
const ready = () => !container.querySelector("[aria-busy]");
async function render(token: string | null = TOKEN) {
  await act(async () => root.render(<JoinApp token={token} />));
  await settle(ready);
}
function button(label: string) {
  const found = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  expect(found, label).toBeDefined();
  return found!;
}
async function click(label: string) {
  const pressed = button(label);
  await act(async () => pressed.click());
  await settle(() => !pressed.disabled || !pressed.isConnected);
}
/** Open in browser goes to the person's own workspace page; Open in dohc sits beside it. */
function expectOpenActions(grantId: string) {
  const browser = container.querySelector<HTMLAnchorElement>("a.join-open")!;
  expect(browser.textContent).toBe("Open in browser");
  expect(browser.getAttribute("href")).toBe(`/s/workspace/${grantId}`);
  expect(button("Open in dohc")).toBeDefined();
}

it("takes the token from the link, clears it from the address bar, and keeps it in the tab through sign-up", () => {
  history.replaceState(null, "", `/join#${TOKEN}`);
  expect(takeJoinToken()).toBe(TOKEN);
  expect(location.hash).toBe("");
  expect(location.pathname).toBe("/join");
  // Back from sign-up, the address has no token; the tab still does.
  expect(takeJoinToken()).toBe(TOKEN);
  history.replaceState(null, "", "/join#not a token");
  sessionStorage.clear();
  expect(takeJoinToken()).toBeNull();
  expect(location.hash).toBe("");
});

it("previews the workspace and its owner, joins, and opens it in the browser or in dohc", async () => {
  sessionStorage.setItem("dohc.join.token", TOKEN);
  const fetch = server({
    "/api/account/session": signedIn,
    "/api/members/join-preview": (body) => {
      expect(body).toEqual({ token: TOKEN });
      return jsonResponse(PREVIEW);
    },
    "/api/members/join": (body) => {
      expect(body).toEqual({ token: TOKEN });
      return jsonResponse(JOINED);
    },
  });
  await render();
  expect(heading()?.textContent).toBe("Join Community");
  expect(text()).toContain("Ana owns this workspace.");
  expect(text()).toContain(
    "People in it will see your name. The owner and admins will also see your email.",
  );
  expect(text()).not.toContain("can't open");
  expect(container.querySelector("a.join-open")).toBeNull();
  expect(text()).toContain("Signed in as Sam · Sign out");
  await click("Join workspace");
  expect(heading()?.textContent).toBe("You joined Community.");
  expect(text()).not.toContain("can't open");
  expectOpenActions("grant-1");
  expect(text()).toContain("Signed in as Sam · Sign out");
  expect(sessionStorage.getItem("dohc.join.token")).toBeNull();
  expect(paths(fetch)).toEqual([
    "/api/account/session",
    "/api/members/join-preview",
    "/api/members/join",
  ]);
});

it("asks to sign in again when the session ends before joining", async () => {
  server({
    "/api/account/session": signedIn,
    "/api/members/join-preview": () => jsonResponse(PREVIEW),
    "/api/members/join": () => jsonResponse({ ok: false, code: "signed_out" }, 401),
  });
  await render();
  await click("Join workspace");
  expect(heading()?.textContent).toBe("Join a workspace on dohc");
  expect(text()).toContain("Your sign-in ended. Sign in again to join.");
});

it("retries a failed sign-out as a sign-out, never a join", async () => {
  let up = false;
  const fetch = server({
    "/api/account/session": signedIn,
    "/api/members/join-preview": () => jsonResponse(PREVIEW),
    "/api/members/join": () => jsonResponse(JOINED),
    "/api/account/sign-out": () =>
      up ? jsonResponse({ ok: true }) : jsonResponse({ ok: false }, 500),
  });
  await render();
  await click("Sign out");
  expect(heading()?.textContent).toBe("Join Community");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "dohc could not sign you out. Try again",
  );
  up = true;
  await click("Try again");
  expect(paths(fetch)).not.toContain("/api/members/join");
  expect(paths(fetch).filter((path) => path === "/api/account/sign-out")).toHaveLength(2);
  expect(heading()?.textContent).toBe("Join a workspace on dohc");
});

it("asks a person with no token in this tab to open the invite link again, and asks the server nothing", async () => {
  // A person who confirmed their email in another tab arrives here signed in, without the token.
  const fetch = server({ "/api/account/session": signedIn });
  await render(null);
  expect(heading()?.textContent).toBe("Open your invite link again.");
  expect(text()).toContain("To join, open the whole invite link you were sent.");
  expect(fetch).not.toHaveBeenCalled();
});

it("launches dohc://connect when Open in dohc is clicked after joining", async () => {
  const assign = vi.fn();
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, origin: "https://share.dohc.test", assign },
  });
  try {
    sessionStorage.setItem("dohc.join.token", TOKEN);
    server({
      "/api/account/session": signedIn,
      "/api/members/join-preview": () => jsonResponse(PREVIEW),
      "/api/members/join": () => jsonResponse(JOINED),
    });
    await render();
    await click("Join workspace");
    await click("Open in dohc");
    expect(assign).toHaveBeenCalledWith("dohc://connect?server=https%3A%2F%2Fshare.dohc.test");
    expect(text()).toContain("If dohc didn't open");
  } finally {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
  }
});
