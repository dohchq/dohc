// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { type NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import NamedRecipientApp from "./NamedRecipientApp";
import { jsonResponse, settle, setControlValue } from "./testing";

const sessions: {
  state: NamedLiveBrowserState;
  close: ReturnType<typeof vi.fn>;
  notify(): void;
  path: string;
}[] = [];
vi.mock("@dohc/ydoc-projection/named-live-browser-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@dohc/ydoc-projection/named-live-browser-transport")>();
  return {
    ...actual,
    createNamedLiveBrowserTransport: vi.fn(() => {
      let close = () => {};
      return {
        close: () => close(),
        select(selection: { objectId: string }) {
          close();
          const doc = markdownToYDoc(`Draft ${selection.objectId}`),
            listeners = new Set<(state: NamedLiveBrowserState) => void>();
          const row = {
            path: selection.objectId,
            state: {
              status: "syncing",
              reason: null,
              binding: null,
              hostEpoch: null,
              pendingUpdates: 0,
              unsent: false,
              pendingBytes: 0,
              lastApplied: null,
              typingAhead: false,
              typingStopped: false,
            } as NamedLiveBrowserState,
            close: vi.fn(),
            notify() {
              for (const listener of listeners) listener(current());
            },
          };
          let held = false;
          const current = () => {
            held ||= row.state.status === "live";
            return { ...row.state, holds: held };
          };
          sessions.push(row);
          close = row.close;
          return {
            id: doc.guid,
            doc,
            state: current,
            close: row.close,
            edit(change: () => void) {
              if (row.state.status !== "live") return false;
              change();
              return true;
            },
            subscribe(listener: (state: NamedLiveBrowserState) => void) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            reconnect: vi.fn(async () => {}),
            disconnect: vi.fn(),
            onRemovedText: () => () => {},
            unsentText: () => (current().unsent ? { text: " typed here", deletes: false } : null),
          };
        },
      };
    }),
  };
});
const limits = {
  provider: {
    frames: {
      receive: {
        maxFrameBytes: 1024,
        maxStateVectorBytes: 4096,
        maxUpdateBytes: 8192,
        maxSyncBytes: 16384,
      },
      maxQueuedBytes: 16384,
      maxQueuedFrames: 64,
      maxControlBytes: 4096,
      maxControlFrames: 8,
      maxAssemblyBytes: 16384,
    },
    maxPendingUpdateBytes: 16384,
    maxPendingUpdates: 8,
    maxDeliveryAttempts: 4,
  },
  maxHttpResponseBytes: 16384,
  maxSocketBufferedBytes: 16384,
  connectTimeoutMs: 2000,
  sendTimeoutMs: 500,
  drainPollMs: 10,
};
const files = (grantId = "grant", userId = "alice") => ({
  subjectName: "Trip",
  sharerName: "Ana (ana@example.test)",
  access: "edit",
  userId,
  workspaceId: `named:${grantId}`,
  shareId: "share",
  grantId,
  limits,
  files: [
    { objectId: "a", path: "docs/a.md" },
    { objectId: "b", path: "docs/b.md" },
  ],
});
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  sessions.length = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});
const ready = () =>
  !container.textContent?.includes("Checking your account") &&
  !container.textContent?.includes("Opening shared files");
async function render(grantId = "grant") {
  await act(async () => root.render(<NamedRecipientApp grantId={grantId} />));
  await settle(ready);
}
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === text,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await settle(ready);
}
it("signs in through the account endpoint, opens current files, and waits for live state before enabling edits", async () => {
  let signedIn = false;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/account/session")
      return jsonResponse({ user: signedIn ? { id: "alice", name: "Alice" } : null });
    if (path === "/api/account/sign-in") {
      expect(JSON.parse(String(init?.body))).toEqual({
        email: "alice@example.test",
        password: "secret",
      });
      signedIn = true;
      return jsonResponse({ ok: true, user: { id: "alice", name: "Alice" } });
    }
    if (path === "/api/live/named-documents") {
      expect(JSON.parse(String(init?.body))).toEqual({ grantId: "grant" });
      return jsonResponse(files());
    }
    throw Error(path);
  });
  vi.stubGlobal("fetch", fetch);
  await render();
  await act(async () => {
    setControlValue(container.querySelector('input[name="email"]')!, "alice@example.test");
    setControlValue(container.querySelector('input[name="password"]')!, "secret");
  });
  await click("Sign in");
  expect(container.textContent).toContain("Alice");
  await click("docs/a.md");
  expect(container.querySelector('[role="textbox"]')).toBeNull();
  await act(async () => {
    sessions[0]!.state = { ...sessions[0]!.state, status: "live" };
    sessions[0]!.notify();
  });
  expect(container.querySelector('[role="textbox"]')?.getAttribute("contenteditable")).toBe("true");
  expect(fetch.mock.calls.every(([, init]) => init?.credentials === "same-origin")).toBe(true);
});

it("keeps a quarantined draft until explicit discard, then opens a fresh session without merging its old state", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/api/account/session"
        ? jsonResponse({ user: { id: "alice", name: "Alice" } })
        : jsonResponse(files()),
    ),
  );
  await render();
  expect(container.textContent).toContain("Trip");
  expect(container.textContent).toContain("Shared by Ana (ana@example.test)");
  expect(container.textContent).toContain("Edit access");
  expect(container.textContent).toContain(
    "This page shows the shared files only. Open the invitation in the dohc app for everything else.",
  );
  await click("docs/a.md");
  await act(async () => {
    sessions[0]!.state = {
      ...sessions[0]!.state,
      status: "quarantined",
      pendingUpdates: 1,
      unsent: true,
    };
    sessions[0]!.notify();
  });
  expect(container.textContent).toContain("exist only in this tab");
  await click("docs/b.md");
  expect(container.querySelector("dialog")?.open).toBe(true);
  expect(sessions).toHaveLength(1);
  await click("Keep reviewing");
  expect(sessions[0]!.close).not.toHaveBeenCalled();
  await click("docs/b.md");
  await click("Discard draft and continue");
  expect(sessions[0]!.close).toHaveBeenCalledTimes(1);
  expect(sessions).toHaveLength(2);
  expect(container.querySelector('[role="textbox"]')).toBeNull();
  await act(async () => {
    sessions[1]!.state = { ...sessions[1]!.state, status: "live" };
    sessions[1]!.notify();
  });
  expect(container.querySelector('[role="textbox"]')?.textContent).toBe("Draft b");
});

it.each([
  ["wrong account", "could not open this invitation"],
  ["revoked", "The owner removed your access."],
])("rechecks the original edit invitation before showing files (%s)", async (reason, message) => {
  let signedIn = false;
  const grants: unknown[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/account/session")
      return jsonResponse({ user: signedIn ? { id: "alice", name: "Alice" } : null });
    if (String(input) === "/api/live/named-documents") {
      grants.push(JSON.parse(String(init?.body)));
      return reason === "revoked"
        ? jsonResponse({ code: "share_access_removed" }, 404)
        : jsonResponse(files("original-grant", "bob"));
    }
    throw Error(String(input));
  });
  vi.stubGlobal("fetch", fetch);
  await render("original-grant");
  signedIn = true;
  await click("Continue");
  expect(grants).toEqual([{ grantId: "original-grant" }]);
  expect(container.textContent).toContain(message);
  expect(container.textContent).not.toContain("docs/a.md");
  expect(container.textContent).toContain("Sign out");
});

it("refuses an account mismatch in the selected-grant response", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/api/account/session"
        ? jsonResponse({ user: { id: "alice", name: "Alice" } })
        : jsonResponse(files("grant", "bob")),
    ),
  );
  await render();
  expect(container.textContent).toContain("could not open this invitation");
  expect(container.textContent).not.toContain("docs/a.md");
});

it("says the session ended when the account check refuses a file", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/api/account/session"
        ? jsonResponse({ user: { id: "alice", name: "Alice" } })
        : jsonResponse(files()),
    ),
  );
  await render();
  await click("docs/a.md");
  // The transport refuses this way when the account check finds no session or another account.
  await act(async () => {
    sessions[0]!.state = { ...sessions[0]!.state, status: "refused", reason: "account-changed" };
    sessions[0]!.notify();
  });
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Your session ended, or this browser signed in to another account. Choose Refresh files to sign in again.",
  );
});

const AMOUNT = "amount-field";
/** An invitation with one List. `state.user` is who the browser is signed in as. */
function listInvitation(state: {
  user: string | null;
  refusal: () => Response;
  edits: { idempotencyKey: string; value: unknown }[];
}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input),
      body = init?.body ? JSON.parse(String(init.body)) : null;
    if (path === "/api/account/session")
      return jsonResponse({
        user: state.user
          ? { id: state.user, name: state.user === "alice" ? "Alice" : "Bob" }
          : null,
      });
    if (path === "/api/account/sign-in") {
      state.user = String(body.email).split("@")[0]!;
      return jsonResponse({ ok: true });
    }
    if (state.user !== "alice") return state.refusal();
    if (path === "/api/live/named-documents") return jsonResponse(files());
    const results: Record<string, unknown> = {
      collections: { collections: [{ datasetId: "trip", name: "Trip budget" }], nextCursor: null },
      collection: {
        revision: 1,
        revisionSha256: "a".repeat(64),
        tables: [
          {
            tableId: "records",
            name: "Trip budget",
            canDelete: true,
            fields: [
              {
                fieldId: AMOUNT,
                name: "Amount",
                type: "number",
                editable: true,
                reversible: false,
              },
            ],
          },
        ],
      },
      collectionRecords: {
        status: "ready",
        rows: [{ id: "hotel", version: 4, values: { [AMOUNT]: 960 } }],
        nextCursor: null,
        files: {},
      },
      collectionEdit: { saved: { version: 5 } },
      collectionDelete: { saved: { version: 5 } },
    };
    if (body.operation === "collectionEdit") state.edits.push(body.args);
    return jsonResponse({ ok: true, result: results[body.operation] });
  });
}
const named = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (node) => node.getAttribute("aria-label") === name || node.textContent === name,
  );
const alertText = () => container.querySelector('.named-sign-in [role="alert"]')?.textContent;
const cell = () => container.querySelector<HTMLInputElement>(".named-cell-editor input");
async function editAmount(value: string) {
  await click("Trip budget");
  await settle(() => named("Edit Amount: 960") !== undefined);
  await act(async () => named("Edit Amount: 960")!.click());
  setControlValue(cell()!, value);
}
const save = () =>
  act(async () =>
    container.querySelector<HTMLFormElement>("form.named-cell-editor")!.requestSubmit(),
  );
async function signInAs(email: string) {
  setControlValue(container.querySelector('input[name="email"]')!, email);
  setControlValue(container.querySelector('input[name="password"]')!, "secret");
  await click("Sign in");
}

it.each([
  ["no cookie", () => jsonResponse({ ok: false, error: "signed out", code: "signed_out" }, 401)],
  ["an expired session", () => jsonResponse({ ok: false }, 404)],
])("keeps an unsaved List edit through signing in again after %s", async (_cause, refusal) => {
  const state = { user: "alice" as string | null, refusal, edits: [] as never[] };
  const fetch = listInvitation(state);
  vi.stubGlobal("fetch", fetch);
  await render();
  await editAmount("1010");
  state.user = null;
  await save();
  await settle(() => alertText() !== undefined);
  expect(alertText()).toBe("Your session ended. Sign in again.");
  expect(container.querySelector("main.layout")?.hasAttribute("hidden")).toBe(true);
  expect(container.textContent).not.toContain("Alice");
  const refused = fetch.mock.calls
    .map(([, init]) => (init?.body ? JSON.parse(String(init.body)) : null))
    .find((body) => body?.operation === "collectionEdit").args;

  await signInAs("alice@example.test");
  expect(container.querySelector(".named-sign-in")).toBeNull();
  expect(container.querySelector("main.layout")?.hasAttribute("hidden")).toBe(false);
  expect(cell()?.value).toBe("1010");
  expect(container.textContent).toContain("dohc could not confirm the save.");
  expect(state.edits).toHaveLength(0);
  await act(async () => named("Try again")!.click());
  await settle(() => named("Edit Amount: 1010") !== undefined);
  expect(state.edits).toEqual([refused]);
});

it("keeps an unconfirmed List delete through signing in again", async () => {
  const state = {
    user: "alice" as string | null,
    refusal: () => jsonResponse({ ok: false }, 404),
    edits: [] as never[],
  };
  const answer = listInvitation(state);
  let answerCheck = () => {};
  const held = new Promise<void>((resolve) => (answerCheck = resolve));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!state.user && String(input) === "/api/account/session") await held;
    return answer(input, init);
  });
  await render();
  await click("Trip budget");
  await settle(() => named("Delete") !== undefined);
  await click("Delete");
  state.user = null;
  await click("Confirm delete");
  // The account check answers after the page shows the delete as unconfirmed.
  await settle(() => container.textContent!.includes("dohc could not confirm the delete."));
  await act(async () => answerCheck());
  await settle(() => alertText() !== undefined);
  await signInAs("alice@example.test");
  expect(container.querySelector(".named-sign-in")).toBeNull();
  expect(container.textContent).toContain("dohc could not confirm the delete.");
  await click("Confirm delete");
  await settle(() => named("Confirm delete") === undefined);
  expect(named("Edit Amount: 960")).toBeUndefined();
});

it("warns before an unsaved List edit goes when another account signs in, and sends nothing", async () => {
  const state = {
    user: "alice" as string | null,
    refusal: () => jsonResponse({ ok: false }, 404),
    edits: [] as never[],
  };
  vi.stubGlobal("fetch", listInvitation(state));
  await render();
  await editAmount("1010");
  state.user = null;
  await save();
  await settle(() => alertText() !== undefined);
  await signInAs("bob@example.test");
  expect(container.querySelector("dialog")?.textContent).toContain("Discard this draft?");
  await click("Keep reviewing");
  expect(cell()?.value).toBe("1010");
  expect(state.edits).toHaveLength(0);
});

it("shows the sign-in form when a List cannot open because the session ended", async () => {
  const state = {
    user: "alice" as string | null,
    refusal: () => jsonResponse({ ok: false, code: "signed_out" }, 401),
    edits: [] as never[],
  };
  vi.stubGlobal("fetch", listInvitation(state));
  await render();
  await settle(() => named("Trip budget") !== undefined);
  state.user = null;
  await click("Trip budget");
  await settle(() => alertText() !== undefined);
  expect(alertText()).toBe("Your session ended. Sign in again.");
  expect(container.querySelector("main.layout")).toBeNull();
});

it("keeps today's message when a List refuses an account that is still signed in", async () => {
  const state = {
    user: "alice" as string | null,
    refusal: () => jsonResponse({ ok: false }, 404),
    edits: [] as never[],
  };
  const answer = listInvitation(state);
  const checks = () =>
    answer.mock.calls.filter(([input]) => String(input) === "/api/account/session").length;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(init?.body).includes('"collectionEdit"')
      ? jsonResponse({ ok: false }, 404)
      : answer(input, init),
  );
  await render();
  await editAmount("1010");
  const before = checks();
  await save();
  await settle(() => checks() > before);
  await settle(() => container.textContent!.includes("dohc could not confirm the save."));
  expect(container.querySelector(".named-sign-in")).toBeNull();
  expect(cell()?.value).toBe("1010");
});
