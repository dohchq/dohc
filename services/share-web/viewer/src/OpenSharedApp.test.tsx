// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenSharedApp } from "./OpenSharedApp";
import { settle } from "./testing";

const PUB = "a".repeat(64);
const SESSION = "S".repeat(12);
const HANDOFF = "H".repeat(43);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

describe("OpenSharedApp", () => {
  it("offers 1-click Continue as <name> when signed in, sends expectedUserId, and clears stale account on 409", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    let accountStepStatus = 409;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, body });
        if (url === "/api/account/session") {
          return jsonResponse({ user: { id: "user-ana", name: "Ana" } });
        }
        if (url === "/api/apps/sign-in") {
          if (accountStepStatus === 409) {
            return jsonResponse(
              {
                code: "APP_SIGN_IN_ACCOUNT_CHANGED",
                message: "Your dohc sign-in changed. Reload this page to continue.",
              },
              409,
            );
          }
          return jsonResponse({ email: "ana@dohc.test" });
        }
        if (url === "/api/apps/launch") {
          return jsonResponse({
            action: `https://${"b".repeat(48)}.apps.test/bootstrap`,
            handoff: HANDOFF,
          });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );

    act(() =>
      root.render(<OpenSharedApp session={SESSION} publicationId={PUB} leading intent="sign-in" />),
    );
    await settle(() => button("Continue as Ana") !== undefined);
    expect(host.textContent).toContain("can see your dohc email address");

    // Account switched -> 409 hides stale button and shows readable message.
    act(() => button("Continue as Ana")!.click());
    await settle(() => host.textContent!.includes("Your dohc sign-in changed."));
    expect(calls.find((c) => c.url === "/api/apps/sign-in")?.body).toEqual({
      discriminator: SESSION,
      publicationId: PUB,
      step: "account",
      expectedUserId: "user-ana",
    });
    expect(button("Continue as Ana")).toBeUndefined();

    // Fresh mount with matching account succeeds in 1 click and launches app.
    accountStepStatus = 200;
    act(() => root.unmount());
    root = createRoot(host);
    act(() =>
      root.render(<OpenSharedApp session={SESSION} publicationId={PUB} leading intent="sign-in" />),
    );
    await settle(() => button("Continue as Ana") !== undefined);
    act(() => button("Continue as Ana")!.click());
    await settle(() => calls.some((c) => c.url === "/api/apps/launch"));
  });

  it("never auto-launches on cold load, non-leading views, or back_forward, and auto-launches once after prior acknowledgement", async () => {
    const launchFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/apps/launch") {
        return jsonResponse({
          action: `https://${"b".repeat(48)}.apps.test/bootstrap`,
          handoff: HANDOFF,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", launchFetch);

    // Cold load does NOT auto-launch.
    act(() => root.render(<OpenSharedApp session={SESSION} publicationId={PUB} leading />));
    await Promise.resolve();
    expect(launchFetch).not.toHaveBeenCalled();

    // Clicking Open app records acknowledgement and launches.
    act(() => button("Open app")!.click());
    await settle(() => launchFetch.mock.calls.length === 1);

    // Non-leading mount (e.g. file browsing / onlySessionApp) NEVER auto-launches even after acknowledgement.
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(<OpenSharedApp session={SESSION} publicationId={PUB} leading={false} />));
    await Promise.resolve();
    expect(launchFetch).toHaveBeenCalledTimes(1);

    // Back/forward navigation NEVER auto-launches even when leading & acknowledged.
    const origGetEntries = performance.getEntriesByType;
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: () => [{ type: "back_forward" }],
    });
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(<OpenSharedApp session={SESSION} publicationId={PUB} leading />));
    await Promise.resolve();
    expect(launchFetch).toHaveBeenCalledTimes(1);

    // Normal leading navigation after prior acknowledgement DOES auto-launch once,
    // including under React StrictMode double-mount (mount 1 aborts, remount succeeds).
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: () => [{ type: "navigate" }],
    });
    const submittedBefore = HTMLFormElement.prototype.submit;
    let submits = 0;
    HTMLFormElement.prototype.submit = function () {
      submits += 1;
    };
    act(() => root.unmount());
    root = createRoot(host);
    act(() =>
      root.render(
        <StrictMode>
          <OpenSharedApp session={SESSION} publicationId={PUB} leading />
        </StrictMode>,
      ),
    );
    await settle(() => submits === 1);
    expect(launchFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
    HTMLFormElement.prototype.submit = submittedBefore;

    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: origGetEntries,
    });
  });

  it("never auto-launches or records acknowledgement on a cold sign-out link", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "/api/apps/sign-in") return new Response(null, { status: 204 });
        return jsonResponse({
          action: `https://${"c".repeat(48)}.apps.test/bootstrap`,
          handoff: HANDOFF,
        });
      }),
    );

    act(() =>
      root.render(
        <OpenSharedApp session={SESSION} publicationId={PUB} leading intent="sign-out" />,
      ),
    );
    await settle(() => button("Open app") !== undefined);
    expect(calls).toEqual(["/api/apps/sign-in"]);
    expect(sessionStorage.length).toBe(0);
  });
});
