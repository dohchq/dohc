// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WorkspaceApp from "./WorkspaceApp";
import { jsonResponse, setControlValue } from "./testing";

// The workspaces page's list of the account's devices, against a stand-in for share-web's answers.

type Device = {
  sessionId: string;
  createdAtMs: number;
  client: string | null;
  kind: string | null;
  current: boolean;
};
const browser: Device = {
  sessionId: "browser-1",
  createdAtMs: 3_000,
  client: "Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0",
  kind: "browser",
  current: true,
};
const phone: Device = {
  sessionId: "phone-1",
  createdAtMs: 2_000,
  client: "dohc-phone (Android)",
  kind: "phone",
  current: false,
};
const laptop: Device = {
  sessionId: "desktop-1",
  createdAtMs: 1_000,
  client: "dohc-desktop (Windows)",
  kind: "desktop",
  current: false,
};

let container: HTMLDivElement, root: Root;
let signedIn: string | null;
let devices: Device[];
let accountId: string;
let removals: unknown[];
// What the next requests answer instead: an HTTP status, by path.
let broken: Record<string, number>;
// Holds the workspaces back.
let workspaces: Promise<void> | undefined;
let onRemove: (sessionId: string) => Response | Promise<Response>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  signedIn = "ana";
  accountId = "ana";
  devices = [phone, browser, laptop];
  removals = [];
  broken = {};
  workspaces = undefined;
  onRemove = (sessionId) => {
    devices = devices.filter((device) => device.sessionId !== sessionId);
    return jsonResponse({ ok: true, accountId, sessionId });
  };
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(
      String(input instanceof Request ? input.url : input),
      location.href,
    );
    if (broken[pathname]) return jsonResponse({ ok: false }, broken[pathname]);
    switch (pathname) {
      case "/api/account/session":
        return jsonResponse({ user: signedIn && { id: signedIn, name: "Ana" } });
      case "/api/account/sign-in":
        signedIn = "ana";
        return jsonResponse({ ok: true, user: { id: "ana", name: "Ana" } });
      case "/api/workspaces":
        await workspaces;
        return jsonResponse({ ok: true, owned: [{ workspaceId: "home", name: "Home" }] });
      case "/api/account-devices":
        return jsonResponse({ ok: true, accountId, sessions: devices });
      case "/api/account-devices/remove": {
        const body = JSON.parse(String(init?.body)) as { sessionId: string };
        removals.push(body);
        return onRemove(body.sessionId);
      }
      default:
        return jsonResponse({}, 404);
    }
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  history.replaceState(null, "", "/");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
});

/** Lets every answered request reach the page. */
const idle = () =>
  act(async () => {
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve));
  });
async function open(path = "/workspaces") {
  history.replaceState(null, "", path);
  await act(async () => root.render(<WorkspaceApp target={{ kind: "list" }} />));
  await idle();
}
const section = () => container.querySelector("#devices");
const rows = () => [...container.querySelectorAll(".device-row")].map((row) => row.textContent);
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((item) =>
    (item.getAttribute("aria-label") ?? item.textContent)!.startsWith(name),
  )!;
const click = async (name: string) => {
  await act(async () => button(name).click());
  await idle();
};

it("lists this browser first and offers to remove only the others", async () => {
  await open();
  expect(rows()).toHaveLength(3);
  expect(rows()[0]).toMatch(/^This browserSigned in /);
  expect(rows()[1]).toMatch(/^dohc on AndroidSigned in .*Remove$/);
  expect(rows()[2]).toMatch(/^dohc on WindowsSigned in .*Remove$/);
});

it("says what removing a phone does before it happens, and Cancel changes nothing", async () => {
  await open();
  await click("Remove dohc on Android");
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Remove dohc on Android?");
  expect(dialog.textContent).toContain("Its browser may still be signed in");
  expect(removals).toEqual([]);
  await click("Cancel");
  expect(container.querySelector("dialog")).toBeNull();
  expect(removals).toEqual([]);
});

const removePhone = async () => {
  await click("Remove dohc on Android");
  await act(async () => container.querySelector<HTMLButtonElement>("dialog .danger")!.click());
  await idle();
};

it("removes the device the person chose", async () => {
  await open();
  await removePhone();
  expect(removals).toEqual([{ sessionId: "phone-1" }]);
  expect(rows()).toHaveLength(2);
  expect(section()!.textContent).not.toContain("Android");
});

it("removes one at a time", async () => {
  let answer!: (response: Response) => void;
  onRemove = () => new Promise((resolve) => (answer = resolve));
  await open();
  await removePhone();
  expect(button("Remove dohc on Windows").disabled).toBe(true);
  devices = [browser, laptop];
  await act(async () => answer(jsonResponse({ ok: true, accountId, sessionId: "phone-1" })));
  await idle();
  expect(button("Remove dohc on Windows").disabled).toBe(false);
});

it("says it could not confirm a removal only while the device is still listed", async () => {
  onRemove = () => jsonResponse({ ok: false }, 503);
  await open();
  await removePhone();
  expect(rows()).toHaveLength(3);
  expect(section()!.querySelector("[role=alert]")!.textContent).toContain(
    "dohc could not confirm that dohc on Android was removed.",
  );
  // The answer was lost, but the device had gone.
  onRemove = () => {
    devices = [browser, laptop];
    return jsonResponse({ ok: false }, 503);
  };
  await removePhone();
  expect(rows()).toHaveLength(2);
  expect(section()!.querySelector("[role=alert]")).toBeNull();
});

it.each([
  ["drops a device the server said is gone", true, 2],
  ["keeps a device nothing said is gone", false, 3],
])("when the list can't be read again, %s", async (_name, confirmed, left) => {
  onRemove = (sessionId) => {
    broken["/api/account-devices"] = 503;
    return confirmed
      ? jsonResponse({ ok: true, accountId, sessionId })
      : jsonResponse({ ok: false }, 503);
  };
  await open();
  await removePhone();
  expect(rows()).toHaveLength(left);
  expect(section()!.querySelector("[role=alert]") === null).toBe(confirmed);
});

const switchAccount = () => {
  accountId = signedIn = "ben";
};
const switchOnRemoval = async () => {
  await open();
  await removePhone();
};
it.each([
  [
    "the devices answer for it",
    async () => {
      onRemove = () => {
        switchAccount();
        return jsonResponse({ ok: false }, 404);
      };
      await switchOnRemoval();
    },
  ],
  [
    "the devices can't be read again",
    async () => {
      onRemove = () => {
        switchAccount();
        broken["/api/account-devices"] = 503;
        return jsonResponse({ ok: false }, 503);
      };
      await switchOnRemoval();
    },
  ],
  [
    "the workspaces can't be read again",
    async () => {
      broken["/api/workspaces"] = 503;
      await open();
      expect(rows()).toHaveLength(3);
      expect(container.textContent).toContain("Signed in as Ana");
      switchAccount();
      await click("Try again");
    },
  ],
])("shows nothing of an account once another one signed in and %s", async (_name, happens) => {
  await happens();
  expect(rows()).toEqual([]);
  expect(container.textContent).toContain("signed in to another account");
  expect(container.textContent).not.toContain("Ana");
  expect(container.textContent).not.toContain("Home");
  expect([...container.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
    "Reload",
  ]);
});

it("brings the devices into view once the workspaces above them are in", async () => {
  const scrolled = vi.fn();
  Element.prototype.scrollIntoView = scrolled;
  let answer!: () => void;
  workspaces = new Promise((resolve) => (answer = resolve));
  await open("/workspaces#devices");
  expect(rows()).toHaveLength(3);
  expect(scrolled).not.toHaveBeenCalled();
  await act(async () => answer());
  await idle();
  expect(scrolled).toHaveBeenCalledTimes(1);
  expect(scrolled.mock.contexts[0]).toBe(section());
});

it("asks for a sign-in when this browser's own ended", async () => {
  await open();
  onRemove = () => {
    signedIn = null;
    broken["/api/account-devices"] = 401;
    return jsonResponse({ ok: false }, 401);
  };
  await removePhone();
  expect(container.textContent).toContain("Your session ended.");
});

it("still lists the devices when the workspaces can't load", async () => {
  broken["/api/workspaces"] = 503;
  await open();
  expect(container.textContent).toContain("dohc could not load your workspaces.");
  expect(rows()).toHaveLength(3);
});

it("offers Try again when the devices can't load, and the workspaces stay", async () => {
  broken["/api/account-devices"] = 503;
  await open();
  expect(section()!.textContent).toContain("this server may need an update.");
  expect(container.textContent).toContain("Home");
  broken = {};
  await act(async () =>
    [...section()!.querySelectorAll("button")]
      .find((item) => item.textContent === "Try again")!
      .click(),
  );
  await idle();
  expect(rows()).toHaveLength(3);
});

it("stays on the devices after signing in from the account page's link", async () => {
  signedIn = null;
  await open("/workspaces#devices");
  expect([...container.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toContain(
    "/account/sign-in?next=%2Fworkspaces",
  );
  for (const [name, value] of [
    ["email", "ana@example.test"],
    ["password", "secret"],
  ])
    await act(async () =>
      setControlValue(container.querySelector<HTMLInputElement>(`input[name=${name}]`)!, value!),
    );
  await click("Sign in");
  // One home would open its canvas after a sign-in here.
  expect(location.pathname).toBe("/workspaces");
  expect(rows()).toHaveLength(3);
});
