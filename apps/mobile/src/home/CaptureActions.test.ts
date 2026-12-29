// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createAccount, type SignIn } from "../server/account";
import { createCaptureQueue, type CaptureQueue } from "../server/captureQueue";
import { keptDisk } from "../server/testKeptDisk";
import { memoryStore, testServer } from "../server/testServer";
import { CaptureActions } from "./CaptureActions";

let stores: { signIn: SignIn; captureQueue: CaptureQueue };
vi.mock("../account/AccountProvider", () => ({ useAccountStores: () => stores }));
vi.mock("../haptics", () => ({ haptics: { refused: vi.fn() } }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../touch", () => ({ TOUCH: 44, ripple: () => ({}) }));
vi.mock("../SpringPressable", () => ({
  SpringPressable: ({ onPress, children }: { onPress(): void; children: ReactNode }) =>
    h("button", { onClick: onPress }, children),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Alert: { alert: vi.fn() },
  StyleSheet: { create: (s: unknown) => s },
  Text: ({ children }: { children: ReactNode }) => h("span", null, children),
}));

afterEach(() => {
  vi.resetAllMocks();
});

async function show(stage: "refused" | "queued" | "withheld") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("crypto", webcrypto);
  const server = testServer();
  const { store } = memoryStore({
    origin: server.origin,
    userId: "ana",
    token: "test",
    email: "ana@example.org",
  });
  const account = createAccount({ store, fetch: server.fetch });
  await account.restore();
  const state = account.state();
  if (state.status !== "signed-in") throw new Error("Expected a signed-in phone");
  const disk = keptDisk();
  const queue = createCaptureQueue({ store: disk.launch() });
  stores = { signIn: state.signIn, captureQueue: queue };
  onTestFinished(queue.follow(account));
  const draft = { workspaceId: "home", requestId: "one", body: "Only copy", kind: "note" } as const;
  server.on("POST", "/sync/home/ops/captureInboxItem", { status: 413 });
  if (stage === "withheld") {
    disk.failCommits = { match: /stage = 'queued'/, lands: false };
    await expect(queue.enqueue(draft)).rejects.toThrow();
    disk.failCommits = null;
  } else await queue.enqueue({ ...draft, photo: stage === "queued" ? "/9j/AAAA" : undefined });
  await vi.waitUntil(() => queue.state().items[0]?.stage === stage);
  const capture = queue.state().items[0]!;
  const screen = document.createElement("div");
  const root = createRoot(screen);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  const onEdit = vi.fn();
  await act(async () =>
    root.render(h(CaptureActions, { capture, onEdit: stage === "queued" ? undefined : onEdit })),
  );
  const press = (label: string) =>
    act(async () => {
      [...screen.querySelectorAll("button")]
        .find((button) => button.textContent === label)!
        .click();
    });
  const answer = (label: string) =>
    act(async () => {
      const buttons = vi.mocked(Alert.alert).mock.lastCall?.[2];
      const action = buttons?.find((button) => button.text === label);
      if (!action?.onPress) throw new Error(`No ${label} in the confirmation`);
      action.onPress();
    });
  return { queue, disk, draft, press, answer, onEdit };
}

it.each(["refused", "queued"] as const)(
  "keeps the %s capture on Cancel and deletes it only on Discard",
  async (stage) => {
    const { queue, disk, press, answer, onEdit } = await show(stage);
    await press("Discard");
    expect(queue.state().items[0]?.body).toBe("Only copy");
    const [, message, buttons] = vi.mocked(Alert.alert).mock.lastCall!;
    expect(buttons).toMatchObject([
      { text: "Cancel", style: "cancel" },
      { text: "Discard", style: "destructive" },
    ]);
    expect(message).toContain("can't be undone");
    await answer("Cancel");
    expect(queue.state().items[0]?.body).toBe("Only copy");
    const photo = stage === "queued";
    expect(await queue.readPhoto("one")).toBe(photo ? "/9j/AAAA" : null);
    if (photo) expect(message).toContain("photo");
    else {
      await press("Edit");
      expect(onEdit).toHaveBeenCalledWith(queue.state().items[0]);
    }
    await press("Discard");
    await answer("Discard");
    await vi.waitUntil(() => queue.state().items.length === 0);
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
    expect(disk.sql("SELECT request_id FROM capture_photos")).toEqual([]);
  },
);

it("ignores a late confirmation for a withheld draft that has since been edited", async () => {
  const { queue, draft, press, answer } = await show("withheld");
  await press("Discard");
  expect(queue.state().items[0]?.body).toBe("Only copy");
  await queue.enqueue({ ...draft, body: "New edits", photo: "/9j/BBBB" });
  await answer("Discard");
  expect(queue.state().items[0]?.body).toBe("New edits");
  expect(await queue.readPhoto("one")).toBe("/9j/BBBB");
});
