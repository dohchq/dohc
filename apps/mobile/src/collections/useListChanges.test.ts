// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { readLists } from "../server/receivedLists";
import { signedIn } from "../server/testApps";
import { deferred, testServer, type Answer } from "../server/testServer";
import { useListChanges } from "./useListChanges";

let account: ReturnType<typeof signedIn>;
let back: () => void;
const confirm = vi.fn(async () => true);
vi.mock("../account/AccountProvider", () => ({ useSignIn: () => account }));
vi.mock("../backCloses", () => ({
  useBackCloses: (_open: boolean, run: () => void) => {
    back = run;
  },
}));
vi.mock("../confirm", () => ({ confirm: () => confirm(), useAskDiscardEdits: () => confirm }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("expo-router", () => ({ usePreventRemove: () => {} }));
vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("react-native", () => ({ Text: "span", View: "div" }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({ children }: { children: ReactNode }) => h("div", null, children),
}));
vi.mock("../notices/ActionPill", () => ({
  ActionPill: ({ label, onPress }: { label: string; onPress(): void }) =>
    h("button", { onClick: onPress }, label),
}));
vi.mock("./FieldInput", () => ({ FieldInput: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  confirm.mockClear();
});

it.each([
  ["Try again", true],
  ["Discard", true],
  ["Try again", null],
  ["Discard", null],
] as const)("resolves %s while hidden when the receipt is %s", async (action, saved) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const server = testServer();
  account = signedIn(server);
  const path = "/sync/account/received-canvases/share-1/lists";
  const ok = (result: object) => ({ status: 200, body: { ok: true, result } });
  const table = {
    tableId: "day",
    name: "Market day",
    primaryFieldId: null,
    canCreate: true,
    canRead: true,
    canDelete: false,
    createFields: [],
    fields: [{ fieldId: "name", name: "Name", type: "text", editable: false, reversible: false }],
  };
  const held = deferred<Answer>();
  server.on(
    "POST",
    path,
    ok({
      datasetId: "fair",
      name: "Print fair",
      revision: 1,
      revisionSha256: "a".repeat(64),
      writeRevision: "b".repeat(64),
      tables: [table],
    }),
    ok({ status: "ready", rows: [], files: {}, relations: {}, nextCursor: null }),
    "offline",
    ...(action === "Try again" ? [ok({ rulesChanged: true })] : []),
    () => held.promise,
  );
  const result = await readLists(
    account.client,
    "share-1",
    "fair",
    "day",
    null,
    new AbortController().signal,
  );
  if (result.kind !== "records") throw Error("Missing records");
  const records = result;
  const host = document.createElement("div"),
    root = createRoot(host);
  const reload = vi.fn();
  function Screen({ visible }: { visible: boolean }) {
    const changes = useListChanges("share-1", visible, records, reload);
    return changes.editor ?? h("button", { onClick: changes.controls(records)?.create }, "New");
  }
  const press = (name: string) =>
    act(async () => {
      const button = [...host.querySelectorAll("button")].find((b) => b.textContent === name);
      expect(button, host.textContent!).toBeDefined();
      button!.click();
    });
  const show = (visible: boolean) => act(async () => root.render(h(Screen, { visible })));
  try {
    await show(true);
    await press("New");
    await press("Create");
    await press(action);
    expect(host.textContent).toContain("Checking whether this saved…");
    expect(host.querySelector("button")).toBeNull();
    expect(server.calls.at(-1)?.body).toMatchObject({ operation: "collectionSaved" });
    await show(false);
    await act(async () => held.resolve(saved ? ok({ saved }) : "offline"));
    await show(true);
    if (saved) {
      expect(host.textContent).toContain("This record had already saved.");
      expect(host.querySelector("button")?.textContent).toBe("OK");
      await act(async () => back());
    }
    expect(host.textContent).toContain(!saved && action === "Try again" ? "Try again" : "New");
    expect(confirm).toHaveBeenCalledTimes(action === "Discard" ? 1 : 0);
  } finally {
    await act(async () => root.unmount());
  }
});
