// @vitest-environment jsdom
import { act, createElement as h, useLayoutEffect, useReducer, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ServerError } from "../server/client";
import { FileViewerScreen } from "./FileViewer";

const world = vi.hoisted(() => ({
  open: vi.fn(),
  data: null as ReturnType<typeof opened> | null,
  signIn: { isCurrent: () => true },
  retry: undefined as (() => void) | undefined,
  /** Every picture that reached the screen, even for one commit. */
  drawn: [] as string[],
  listeners: new Set<() => void>(),
}));
/** The open workspace's store: a new one each time it opens. */
const opened = vi.hoisted(() => (instance: number) => {
  const store = {
    workspaceId: "home",
    instance,
    open: true,
    isOpen: () => store.open,
    retry: vi.fn(),
  };
  return store;
});

vi.mock("react-native", () => {
  const Pass = ({ children }: { children?: ReactNode }) => h("div", null, children);
  return {
    ActivityIndicator: () => h("p", null, "loading"),
    Platform: { OS: "ios" },
    ScrollView: Pass,
    Share: {},
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Pass,
    View: Pass,
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({ path: "Trip/photo.jpg", objectId: "photo" }),
}));
const useChanges = () => {
  const [, again] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    world.listeners.add(again);
    return () => void world.listeners.delete(again);
  }, []);
};
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => {
    useChanges();
    return { data: world.data };
  },
  useSignIn: () => world.signIn,
}));
vi.mock("../icons", () => ({}));
vi.mock("../AndroidHeader", () => ({}));
vi.mock("../RipplePressable", () => ({}));
vi.mock("../SpringPressable", () => ({}));
vi.mock("../touch", () => ({ TOUCH: 44 }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../notices/Toast", () => ({ useShowToast: () => () => {} }));
vi.mock("../server/binaryFiles", () => ({
  isPictureName: () => true,
  MAX_WORKSPACE_DOWNLOAD_BYTES: 1000,
}));
vi.mock("../server/pictureFiles", () => ({ pictureFiles: { open: world.open } }));
vi.mock("../server/phoneShareLinks", () => ({}));
vi.mock("../server/phoneWrites", () => ({ writesIn: () => false }));
vi.mock("../server/workspaceData", () => ({ views: {} }));
vi.mock("../workspace/ListStates", () => ({
  ScreenFailure: ({ onRetry }: { onRetry?: () => void }) => {
    world.retry = onRetry;
    return h("p", null, "failed");
  },
}));
vi.mock("../workspace/useView", () => ({
  useFeed: () => useChanges(),
  useProblemText: () => () => "",
  useView: () => ({ state: { value: null, loading: false, problem: null, failures: 0 } }),
}));
vi.mock("./CsvTable", () => ({}));
vi.mock("./ZoomableImage", () => ({
  ZoomableImage: ({ uri }: { uri: string }) => {
    useLayoutEffect(() => void world.drawn.push(uri));
    return h("p", null, uri);
  },
}));

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  world.open.mockReset();
  world.drawn = [];
});

async function openViewer() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  world.data = opened(1);
  const screen = document.createElement("div");
  const root = createRoot(screen);
  close = () => act(async () => root.unmount());
  await act(async () => root.render(h(FileViewerScreen)));
  return screen;
}

const press = () => act(async () => world.retry?.());

it("offers Try again for a picture that a server restore deleted on its way", async () => {
  world.open
    .mockRejectedValueOnce(new ServerError("cancelled"))
    .mockResolvedValue({ uri: "photo.jpg", size: 1, release() {} });
  const screen = await openViewer();
  expect(screen.textContent).toBe("failed");
  expect(world.open).toHaveBeenCalledOnce();
  await press();
  expect(screen.textContent).toBe("photo.jpg");
});

it("shows nothing of a workspace that stopped, and opens it again at Try again", async () => {
  world.open.mockResolvedValue({ uri: "photo.jpg", size: 1, release() {} });
  const screen = await openViewer();
  expect(screen.textContent).toBe("photo.jpg");
  const stopped = world.data!;
  stopped.open = false;
  await act(async () => world.listeners.forEach((run) => run()));
  expect(screen.textContent).toBe("failed");
  // The workspace opens again, and the server no longer has the picture for this person.
  world.drawn = [];
  world.open.mockRejectedValue(new ServerError("not-found"));
  stopped.retry.mockImplementationOnce(() => {
    world.data = opened(2);
    world.listeners.forEach((run) => run());
  });
  await press();
  expect(stopped.retry).toHaveBeenCalledOnce();
  expect(world.open).toHaveBeenCalledTimes(2);
  expect(world.drawn).toEqual([]);
  expect(screen.textContent).toBe("failed");
});
