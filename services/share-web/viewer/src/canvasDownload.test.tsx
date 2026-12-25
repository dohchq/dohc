// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jsonResponse, settle } from "./testing";
import { workspaceTarget } from "./workspaceTarget";

// When an owner's page downloads the canvas code, and what it shows when that fails.

const HOME = "/s/workspace/owner/home-1";
let host: HTMLDivElement, root: Root, imports: number, answerSession: () => void;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  imports = 0;
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) =>
      String(input) === "/api/account/session"
        ? new Promise<Response>((resolve) => {
            answerSession = () => resolve(jsonResponse({ user: { id: "ana", name: "Ana" } }));
          })
        : new Promise<Response>(() => {}),
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  sessionStorage.clear();
  vi.doUnmock("./OwnerCanvas");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Each page is a new one, which has downloaded nothing yet.
async function open(search: string, canvas: () => object) {
  vi.resetModules();
  vi.doMock("./OwnerCanvas", () => {
    imports += 1;
    return canvas();
  });
  const { default: WorkspaceApp } = await import("./WorkspaceApp");
  await act(async () => root.render(<WorkspaceApp target={workspaceTarget(HOME, search)} />));
}

it("downloads the canvas while the account is checked", async () => {
  await open("?canvas=", () => ({ default: () => <p>The canvas</p> }));
  await settle(() => imports === 1);
  expect(host.textContent).not.toContain("The canvas");
  answerSession();
  await settle(() => host.textContent!.includes("The canvas"));
});

it("never downloads the canvas for someone reading files", async () => {
  await open("", () => ({ default: () => null }));
  answerSession();
  await settle(() => vi.mocked(fetch).mock.calls.length > 1);
  expect(imports).toBe(0);
});

it("offers Reload when the canvas doesn't download, and keeps unsent text", async () => {
  sessionStorage.setItem(
    "dohc.draft.unsent-edits",
    JSON.stringify([{ id: 1, accountId: "ana", path: "trip/plan.md", text: "Leave at ten." }]),
  );
  await open("?canvas=", () => {
    throw new Error("The download failed.");
  });
  await settle(() => imports === 1);
  answerSession();
  await settle(() => host.querySelector("[role=alert]") !== null);
  expect(host.querySelector("h1")?.textContent).toBe("dohc could not open this canvas.");
  expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toContain(
    "Reload",
  );
  expect(host.querySelector(".workspace-kept")?.textContent).toContain("plan.md");
  // The browser asks before a reload while the page holds text nobody else has.
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);

  // Whoever comes back to the page may be someone else, and only a reload asks who is signed in.
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  visibility.mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(host.querySelector("h1")?.textContent).toBe("dohc could not open this canvas.");
  expect(host.querySelector(".workspace-kept")).toBeNull();
  expect(sessionStorage.getItem("dohc.draft.unsent-edits")).toContain("Leave at ten.");
});
