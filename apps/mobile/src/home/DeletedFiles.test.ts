// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { signedIn } from "../server/testApps";
import { testServer, type Answer } from "../server/testServer";
import { DeletedFiles } from "./DeletedFiles";

const world = vi.hoisted(() => ({ current: { id: "" }, signIn: {} }));
vi.mock("react-native", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("div", null, children);
  return { ScrollView: Pass, StyleSheet: { create: (styles: unknown) => styles }, View: Pass };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => ({ data: null }),
  useSignIn: () => world.signIn,
}));
vi.mock("../chats/Workspaces", () => ({ useWorkspaces: () => ({ current: world.current }) }));
vi.mock("../notices/ActionPill", () => ({ ActionPill: () => null }));
vi.mock("../settings/SettingsChrome", () => ({ SettingsLoaded: () => null, settingsStyles: {} }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../workspace/ListStates", () => ({ NoWorkspace: () => null }));
vi.mock("./FileNameSheet", () => ({ useFileLifecycle: () => ({}) }));

afterEach(() => void vi.unstubAllGlobals());

it("stops reading a workspace's deleted pages, and never sends a waiting read, after a switch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const server = testServer();
  const signIn = (world.signIn = signedIn(server));
  const path = (id: string) => `/sync/${id}/ops/deletedFiles`;
  let answer = (_: Answer) => {};
  const page: Answer = {
    status: 200,
    body: { ok: true, result: { ok: true, files: [], nextBefore: 9 } },
  };
  for (const id of ["paging", "waiting", "last"])
    server.on("POST", path(id), () => new Promise((done) => (answer = done)));
  const root = createRoot(document.createElement("div"));
  const show = (id: string) =>
    act(async () => {
      world.current = { id };
      root.render(h(DeletedFiles));
    });
  await show("paging");
  expect(server.calls).toHaveLength(1);
  const { signal } = server.calls[0]!;
  const answered = answer;
  await show("");
  answered(page);
  expect(signal.aborted).toBe(true);

  const ended = new AbortController();
  server.on("POST", "/held", () => new Promise(() => {}));
  for (let n = 0; n < 4; n += 1)
    void signIn.client
      .send("POST", "/held", () => true, {}, { signal: ended.signal, turn: { order: Infinity } })
      .catch(() => {});
  await show("waiting");
  await show("last");
  await act(async () => ended.abort());
  await vi.waitFor(() => expect(server.paths()).toContain(`POST ${path("last")}`));
  expect(server.paths()).not.toContain(`POST ${path("waiting")}`);
  expect(server.paths().filter((each) => each === `POST ${path("paging")}`)).toHaveLength(1);
  await act(async () => root.unmount());
});
