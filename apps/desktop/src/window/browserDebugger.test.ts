import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { leaseDebugger, type DebuggerLease } from "./browserDebugger";

const DOHC = "https://drive.dohc.computer";
const onServer = (url: string) => url.startsWith(DOHC);

function fakeGuest(url = "https://example.com/") {
  const tools = Object.assign(new EventEmitter(), {
    attached: false,
    attach: vi.fn(() => void (tools.attached = true)),
    detach: vi.fn(() => void (tools.attached = false)),
    isAttached: () => tools.attached,
    sendCommand: vi.fn(async () => ({})),
  });
  const guest = Object.assign(new EventEmitter(), {
    url,
    devTools: false,
    debugger: tools,
    isDestroyed: () => false,
    getURL: () => guest.url,
    isDevToolsOpened: () => guest.devTools,
  });
  const leases = new Map<WebContents, DebuggerLease>();
  const take = () => leaseDebugger(guest as unknown as WebContents, leases, onServer);
  const message = (method: string, params: object) => tools.emit("message", {}, method, params);
  return { guest, tools, leases, take, message };
}

it("shares one session per page, and leaves a page with DevTools open alone", () => {
  const page = fakeGuest();
  page.guest.devTools = true;
  const refusal = "Close DevTools on this page before automating it.";
  expect(page.take).toThrow(refusal);
  page.guest.devTools = false;
  page.tools.attach.mockImplementationOnce(() => {
    throw Error("Another debugger is already attached");
  });
  expect(page.take).toThrow(refusal);
  const lease = page.take();
  expect(page.take()).toBe(lease);
  expect(page.tools.attach).toHaveBeenCalledTimes(2);
  expect(page.tools.sendCommand).toHaveBeenCalledWith("Runtime.enable");
  expect(page.tools.sendCommand).toHaveBeenCalledWith("Network.enable");
  // DevTools or a crash took the protocol over. The next call attaches again.
  page.tools.attached = false;
  page.tools.emit("detach", {}, "canceled_by_user");
  expect(page.leases.size).toBe(0);
  expect(page.take()).not.toBe(lease);
  page.guest.emit("destroyed");
  expect(page.leases.size).toBe(0);
  expect(page.tools.detach).toHaveBeenCalledOnce();
});

it("keeps a short list of the page's errors and failed requests, never a dohc server's", () => {
  const page = fakeGuest();
  const lease = page.take();
  for (let i = 0; i < 25; i++)
    page.message("Runtime.consoleAPICalled", { type: "error", args: [{ value: `boom ${i}` }] });
  page.message("Runtime.consoleAPICalled", { type: "log", args: [{ value: "fine" }] });
  page.message("Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught" } });
  page.message("Network.requestWillBeSent", {
    requestId: "r1",
    request: { url: "https://api.example/x" },
  });
  expect(lease.requests.size).toBe(1);
  page.message("Network.loadingFailed", { requestId: "r1", errorText: "net::ERR_FAILED" });
  page.message("Network.requestWillBeSent", { requestId: "r2", request: { url: `${DOHC}/me` } });
  page.message("Network.loadingFailed", { requestId: "r2", errorText: "net::ERR_FAILED" });
  page.message("Network.responseReceived", { response: { url: `${DOHC}/me`, status: 401 } });
  page.message("Network.responseReceived", {
    response: { url: "https://api.example/y", status: 500 },
  });
  page.message("Network.responseReceived", {
    response: { url: "https://api.example/z", status: 200 },
  });
  expect(lease.console).toHaveLength(20);
  expect(lease.console.at(-1)).toBe("error: Uncaught");
  expect(lease.console).not.toContain("log: fine");
  expect(lease.network).toEqual([
    "net::ERR_FAILED https://api.example/x",
    "500 https://api.example/y",
  ]);
  expect(lease.requests.size).toBe(0);
});

it("ends the lease and what it heard once the page or any frame in it sets out for a dohc server", () => {
  const page = fakeGuest();
  // A person's visit to a dohc server leaves nothing for an agent to read afterward.
  page.take().console.push("error: before");
  page.guest.url = `${DOHC}/files`;
  page.message("Runtime.consoleAPICalled", { type: "error", args: [{ value: "token" }] });
  expect(page.leases.size).toBe(0);
  expect(page.tools.detach).toHaveBeenCalledOnce();
  page.guest.url = "https://example.com/";
  expect(page.take().console).toEqual([]);
  for (const [name, args] of [
    ["will-frame-navigate", [{ url: `${DOHC}/embed`, isMainFrame: false }]],
    ["will-redirect", [{ url: `${DOHC}/login`, isMainFrame: true }]],
    ["will-navigate", [{ url: `${DOHC}/`, isMainFrame: true }]],
    ["did-navigate", [{}, `${DOHC}/`]],
  ] as const) {
    const before = page.take();
    page.guest.emit(name, { url: "https://example.com/elsewhere" }, "https://example.com/");
    expect(page.take()).toBe(before);
    page.guest.emit(name, ...args);
    expect([name, page.leases.size]).toEqual([name, 0]);
  }
  expect(page.guest.listenerCount("will-frame-navigate")).toBe(0);
  expect(page.tools.listenerCount("message")).toBe(0);
});
