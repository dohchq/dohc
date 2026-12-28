// @vitest-environment jsdom
import { testBrowserLimits } from "../../src/testing/liveLimits";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { type NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import NamedRecipientApp from "./NamedRecipientApp";
import { initialLiveState } from "./liveTesting";
import { jsonResponse, settle, setControlValue, stubDialogs } from "./testing";

const sessions: {
  state: NamedLiveBrowserState;
  close(): void;
  notify(): void;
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
          const row: (typeof sessions)[number] = {
            state: { ...initialLiveState, status: "syncing" },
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
const limits = testBrowserLimits();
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
beforeEach(stubDialogs);
beforeEach(() => {
  sessions.length = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
        datasetId: "trip",
        revision: 1,
        supportsDeleteHistory: true,
        history: "1".repeat(64),
        revisionSha256: "a".repeat(64),
        tables: [
          {
            tableId: "records",
            name: "Trip budget",
            canDelete: true,
            canCreate: true,
            createFields: [
              { fieldId: "item", name: "Item", type: "text" },
              { fieldId: "receipt", name: "Receipt", type: "attachment" },
            ],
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
        history: "1".repeat(64),
        rows: [{ id: "hotel", version: 4, values: { [AMOUNT]: 960 } }],
        nextCursor: null,
        files: {},
      },
      collectionEdit: { saved: { version: 5 } },
      collectionDelete: { saved: {} },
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

it("keeps an unsaved List edit through signing in again", async () => {
  const state = {
    user: "alice" as string | null,
    refusal: () => jsonResponse({ ok: false, error: "signed out", code: "signed_out" }, 401),
    edits: [] as never[],
  };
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

it("checks the invited account after a 404 and only retries the same delete on request", async () => {
  const answer = listInvitation({
    user: "alice",
    refusal: () => jsonResponse({ ok: false }, 404),
    edits: [],
  });
  let confirmAccount = () => {};
  const held = new Promise<void>((resolve) => (confirmAccount = resolve));
  const deletes: unknown[] = [];
  let checking = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (body?.operation === "collectionDelete") {
      deletes.push(body);
      if (deletes.length === 1) return jsonResponse({ ok: false }, 404);
    }
    if (deletes.length && String(input) === "/api/account/session") {
      checking = true;
      await held;
    }
    return answer(input, init);
  });
  await render();
  await click("Trip budget");
  await settle(() => named("Delete") !== undefined);
  await click("Delete");
  await click("Confirm delete");
  await settle(() => checking);
  expect(named("Confirm delete")).toBeUndefined();
  expect(container.textContent).not.toContain("960");
  expect(container.textContent).not.toContain("dohc could not confirm");
  await act(async () => confirmAccount());
  await settle(() => named("Confirm delete") !== undefined);
  expect(container.textContent).toContain("dohc could not confirm the delete.");
  expect(deletes).toHaveLength(1);
  await click("Confirm delete");
  await settle(() => named("Edit Amount: 960") === undefined);
  expect(deletes).toHaveLength(2);
  expect(deletes[1]).toEqual(deletes[0]);
  expect(deletes[0]).toMatchObject({ args: { history: "1".repeat(64), expectedVersion: 4 } });
});

it("keeps the old record hidden when another account encounters the discard question", async () => {
  const state = { user: "alice", refusal: () => jsonResponse({ ok: false }, 404), edits: [] };
  vi.stubGlobal("fetch", listInvitation(state));
  await render();
  await click("Trip budget");
  await settle(() => named("Delete") !== undefined);
  await click("Delete");
  state.user = "bob";
  await click("Confirm delete");
  await settle(() => container.querySelector("dialog") !== null);
  expect(container.textContent).not.toContain("960");
  expect(named("Confirm delete")).toBeUndefined();
});

it.each(["alice", "bob"])(
  "hides an unconfirmed List delete through signing back in as %s",
  async (user) => {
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
    await settle(() => named("Confirm delete") === undefined);
    expect(container.textContent).not.toContain("dohc could not confirm");
    await act(async () => answerCheck());
    await settle(() => alertText() !== undefined);
    expect(container.textContent).not.toContain("960");
    await signInAs(`${user}@example.test`);
    if (user === "bob") {
      expect(container.textContent).not.toContain("960");
      expect(container.textContent).not.toContain("dohc could not confirm");
      return;
    }
    expect(container.querySelector(".named-sign-in")).toBeNull();
    expect(container.textContent).toContain("dohc could not confirm this change.");
    expect(named("Confirm delete")).toBeUndefined();
    expect(named("Edit Amount: 960")).toBeDefined();
  },
);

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
  expect(container.querySelector("main.layout")?.hasAttribute("hidden")).toBe(true);
  await signInAs("alice@example.test");
  expect(cell()?.value).toBe("1010");
  expect(state.edits).toHaveLength(0);
});

it("leaves an unconfirmed new record hidden on Continue until its account returns", async () => {
  const state = {
    user: "alice" as string | null,
    refusal: () => jsonResponse({ ok: false }, 404),
    edits: [],
  };
  const answer = listInvitation(state);
  vi.stubGlobal("fetch", answer);
  await render();
  await click("Trip budget");
  await click("New record");
  const draft = () => container.querySelector<HTMLTextAreaElement>(".named-create-form textarea");
  setControlValue(draft()!, "Lunch");
  state.user = null;
  await click("Save record");
  await settle(() => alertText() !== undefined);
  state.user = "bob";
  await click("Continue");
  await click("Keep reviewing");
  expect(container.querySelector("main.layout")?.hasAttribute("hidden")).toBe(true);
  expect(draft()).toBeNull();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  state.user = "alice";
  await click("Continue");
  expect(draft()?.value).toBe("Lunch");
  expect(named("Try again")).toBeDefined();
  expect(
    answer.mock.calls.filter(
      ([, init]) => init?.body && JSON.parse(String(init.body)).operation === "collectionCreate",
    ),
  ).toHaveLength(1);
});

it.each(["refusal", "Continue", "sign-in"])(
  "ignores an old %s account reply after someone else signs in",
  async (source) => {
    const state = {
      user: "alice" as string | null,
      refusal: () => jsonResponse({ ok: false }, 404),
      edits: [],
    };
    const answer = listInvitation(state);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let hold = false,
      asked = false;
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body && JSON.parse(String(init.body));
      if (body?.operation === "collectionCreate") {
        sent.push(body.args.idempotencyKey);
        return state.refusal();
      }
      const response = await answer(input, init);
      if (hold && String(input) === "/api/account/session") {
        hold = false;
        asked = true;
        await held;
      }
      return response;
    });
    await render();
    await click("Trip budget");
    await click("New record");
    const draft = () => container.querySelector<HTMLTextAreaElement>(".named-create-form textarea");
    setControlValue(draft()!, "Lunch");
    hold = source === "refusal";
    if (!hold) state.user = null;
    await click("Save record");
    if (source !== "refusal") {
      await settle(() => alertText() !== undefined);
      hold = true;
      if (source === "sign-in") {
        setControlValue(container.querySelector('input[name="email"]')!, "alice@example.test");
        setControlValue(container.querySelector('input[name="password"]')!, "secret");
        await act(async () => named("Sign in")!.click());
      } else {
        state.user = "alice";
        await act(async () => named("Continue")!.click());
      }
    }
    await settle(() => asked);
    state.user = "bob";
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("focus"));
    });
    if (source === "refusal") await click("Keep reviewing");
    await act(async () => release());
    expect(container.querySelector("main.layout")?.hasAttribute("hidden")).toBe(true);
    expect(draft()).toBeNull();
    expect(sent).toHaveLength(1);
    state.user = "alice";
    await click("Continue");
    expect(draft()?.value).toBe("Lunch");
    await click("Try again");
    expect(sent).toEqual([expect.any(String), sent[0]]);
  },
);

it.each(["alice", "bob", "another tab"])(
  "only resumes an invitation picker for the draft owner after signing in as %s",
  async (user) => {
    const state = {
      user: "alice" as string | null,
      refusal: () => jsonResponse({ ok: false }, 404),
      edits: [],
    };
    const answer = listInvitation(state);
    const uploads: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/collection-attachment/upload")) {
        uploads.push(state.user);
        return jsonResponse({
          ok: true,
          result: {
            file: { fileId: "file_9999999999999999", name: "receipt.pdf" },
            replayed: false,
          },
        });
      }
      return answer(input, init);
    });
    await render();
    await click("Trip budget");
    await click("New record");
    const draft = () => container.querySelector<HTMLTextAreaElement>(".named-create-form textarea");
    setControlValue(draft()!, "Lunch");
    const picker = container.querySelector<HTMLInputElement>("input[type=file]")!;
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    Object.defineProperty(picker, "files", {
      value: [new File(["data"], "receipt.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    state.user = user === "another tab" ? "bob" : null;
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
    });
    if (user !== "another tab") await settle(() => alertText() !== undefined);
    expect(draft()).toBeNull();
    expect(uploads).toEqual([]);
    if (user !== "another tab") await signInAs(user + "@example.test");
    if (user !== "alice") {
      expect(container.querySelector("dialog")).not.toBeNull();
      await click("Keep reviewing");
      await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
        window.dispatchEvent(new Event("pageshow"));
        window.dispatchEvent(new Event("focus"));
      });
      expect(uploads).toEqual([]);
      expect(draft()).toBeNull();
      expect(container.querySelector("main.layout")?.hasAttribute("hidden")).toBe(true);
      await signInAs("alice@example.test");
    }
    expect(draft()?.value).toBe("Lunch");
    expect(uploads).toEqual(["alice"]);
    expect(container.textContent).toContain("receipt.pdf");
  },
);
