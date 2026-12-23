// @vitest-environment jsdom
import { act, createElement as h, useReducer, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ServerError } from "../server/client";
import { FileViewerScreen } from "./FileViewer";

const world = vi.hoisted(() => ({
  open: vi.fn(),
  isOpen: true,
  signIn: { isCurrent: () => true },
  retry: undefined as (() => void) | undefined,
  stopped: () => {},
}));
const data = vi.hoisted(() => ({ workspaceId: "home", instance: 1, retry: vi.fn() }));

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
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => ({ data: Object.assign(data, { isOpen: () => world.isOpen }) }),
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
  useFeed: () => {
    const [, again] = useReducer((n: number) => n + 1, 0);
    world.stopped = again;
  },
  useProblemText: () => () => "",
  useView: () => ({ state: { value: null, loading: false, problem: null, failures: 0 } }),
}));
vi.mock("./CsvTable", () => ({}));
vi.mock("./ZoomableImage", () => ({
  ZoomableImage: ({ uri }: { uri: string }) => h("p", null, uri),
}));

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  world.open.mockReset();
  world.isOpen = true;
});

async function openViewer() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  world.isOpen = false;
  await act(async () => world.stopped());
  expect(screen.textContent).toBe("failed");
  await press();
  expect(data.retry).toHaveBeenCalledOnce();
  expect(world.open).toHaveBeenCalledOnce();
});
