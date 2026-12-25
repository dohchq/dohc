import { accountWords } from "@dohc/interface-words/account";
import { appWords } from "@dohc/interface-words/apps";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { canvasWords, changeWords, workspaceWords } from "@dohc/interface-words/workspace";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Platform, useColorScheme, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { PortalProvider } from "react-native-teleport";
import {
  AccountGate,
  AccountProvider,
  useAccount,
  useAccountStores,
} from "../src/account/AccountProvider";
import { captureShown, launchesCapture, useSheetOpen } from "../src/captureLink";
import { demoMode } from "../src/demo";
import { WorkspacesProvider } from "../src/chats/Workspaces";
import { FeedNotice } from "../src/workspace/FeedNotice";
import { AndroidHeader } from "../src/AndroidHeader";
import { UploadProvider } from "../src/home/UploadProvider";
import { CanvasSession } from "../src/canvas/CanvasSession";
import { NoticesProvider, useOptionalNoticesActions } from "../src/notices/NoticesState";
import {
  HideToast,
  NO_TOAST_DOCK,
  SetToastDock,
  ShowToast,
  Toast,
  ToastDockValue,
  useShowToast,
  type ToastDock,
  type ToastMessage,
} from "../src/notices/Toast";
import {
  captureFeedback,
  clearWorkspaceToasts,
  closeToast,
  hideToast,
  NO_TOASTS,
  showToast,
  type ToastSlots,
} from "../src/notices/toastSlots";
import { useKeyboardCover } from "../src/notices/useKeyboardCover";
import { AlertTaps } from "../src/push/AlertTaps";
import { ChoiceSheetHost } from "../src/ChoiceSheet";
import { PageEditors } from "../src/pages/PageEditors";
import { useTheme } from "../src/theme";
import { fileRoute } from "../src/workspace/fileRoute";

// A sample build signs in to no server: its account serves the sample's data from memory (src/account/SampleAccount.tsx).
// src/routes.test.ts reads the next statement as text, on one line.
// oxfmt-ignore
const SampleAccount = __DEV__ || process.env.EXPO_PUBLIC_DOHC_SAMPLE === "1" ? (require("../src/account/SampleAccount") as typeof import("../src/account/SampleAccount")).SampleAccount : null;

// Agent testing on the iOS Simulator opens a sample screen at launch (src/testRoute/sample.ts). The sample test is
// written out, so a build without sample data leaves that module out (src/sampleBuild.ts).
// src/routes.test.ts reads the next statement as text, on one line.
// oxfmt-ignore
const openTestRoute = __DEV__ || process.env.EXPO_PUBLIC_DOHC_SAMPLE === "1" ? (require("../src/testRoute/sample") as typeof import("../src/testRoute/sample")).openTestRoute : null;

const sampleToast: ToastMessage | null =
  __DEV__ || process.env.EXPO_PUBLIC_DOHC_SAMPLE === "1"
    ? {
        tone: "failure",
        sender: "automation",
        title: "Automation “Budget sync” failed",
        body: "The exchange-rate source didn’t answer.",
        action: { label: noticesWords.tryAgain },
      }
    : null;

function WorkspaceToasts({ clearWorkspace }: { clearWorkspace(): void }) {
  const { currentWorkspaceId, captureQueue, workspaces } = useAccount();
  const show = useShowToast();
  const router = useRouter();
  const notices = useOptionalNoticesActions();
  const prevWorkspace = useRef(currentWorkspaceId);
  useEffect(() => {
    if (prevWorkspace.current !== currentWorkspaceId) {
      prevWorkspace.current = currentWorkspaceId;
      clearWorkspace();
    }
  }, [currentWorkspaceId, clearWorkspace]);
  const captureState = useSyncExternalStore(captureQueue.subscribe, captureQueue.state);
  const seenSeq = useRef(captureState.lastEvent?.seq ?? 0);
  useEffect(() => {
    const ev = captureState.lastEvent;
    if (!ev || ev.seq <= seenSeq.current) return;
    seenSeq.current = ev.seq;
    const { toast, notice } = captureFeedback(
      ev,
      currentWorkspaceId,
      workspaces,
      ({ path, objectId }) => router.push(fileRoute("page", ev.workspaceId, path, { objectId })),
    );
    if (toast) show(toast);
    if (notice) notices?.add(notice);
  }, [captureState.lastEvent, currentWorkspaceId, workspaces, notices, show, router]);
  return null;
}

/** Opens each share from another app in its own capture, once no sheet or other capture is open. */
function OpensShared() {
  const { sharedText } = useAccountStores();
  const router = useRouter();
  const capturing = usePathname() === "/capture";
  const sheet = useSheetOpen();
  // Its ID, which stays equal while the same share is next, so an event for another can't open it twice.
  const next = useSyncExternalStore(sharedText.subscribe, () => sharedText.next()?.id ?? null);
  useEffect(() => {
    if (next !== null && !capturing && !sheet)
      router.push({ pathname: "/capture", params: { shared: String(next) } });
  }, [next, capturing, sheet, router]);
  return null;
}

// The toast on screen. It alone follows the route, so a navigation renders it again and not the Notices under it.
function ShownToast({ message, onClose }: { message: ToastMessage | null; onClose(): void }) {
  const pathname = usePathname();
  const keyboardHeight = useKeyboardCover();
  if (!message || (pathname === "/notices" && !message.holdsUndo)) return null;
  return (
    <Toast
      key={message.id ?? message.title}
      message={message}
      keyboardHeight={keyboardHeight}
      onClose={onClose}
    />
  );
}

function ToastHost({ children }: { children: ReactNode }) {
  const [slots, setSlots] = useState<ToastSlots>(
    demoMode === "toast" || demoMode === "toast-copied"
      ? { shown: sampleToast, waiting: null }
      : NO_TOASTS,
  );
  const show = useCallback(
    (message: ToastMessage) => setSlots((current) => showToast(current, message)),
    [],
  );
  const hide = useCallback((id: string) => setSlots((current) => hideToast(current, id)), []);
  const close = useCallback(() => setSlots(closeToast), []);
  const clearWorkspace = useCallback(() => setSlots(clearWorkspaceToasts), []);
  const docksRef = useRef<Map<symbol, ToastDock>>(new Map());
  const [dock, setDock] = useState<ToastDock>(NO_TOAST_DOCK);
  const registerDock = useCallback((next: ToastDock) => {
    const token = Symbol();
    const sync = () => {
      let active = NO_TOAST_DOCK;
      for (const entry of docksRef.current.values()) active = entry;
      setDock((prev) =>
        prev.height === active.height && prev.openedOffset === active.openedOffset ? prev : active,
      );
    };
    docksRef.current.set(token, next);
    sync();
    return () => {
      docksRef.current.delete(token);
      sync();
    };
  }, []);
  return (
    <ShowToast value={show}>
      <HideToast value={hide}>
        <SetToastDock value={registerDock}>
          <ToastDockValue value={dock}>
            <NoticesProvider>
              <View style={{ flex: 1 }}>
                <WorkspaceToasts clearWorkspace={clearWorkspace} />
                <OpensShared />
                {children}
                <ShownToast message={slots.shown} onClose={close} />
              </View>
            </NoticesProvider>
          </ToastDockValue>
        </SetToastDock>
      </HideToast>
    </ShowToast>
  );
}

export const unstable_settings = { anchor: "index" };

export default function RootLayout() {
  const router = useRouter();
  const dark = useColorScheme() === "dark";
  const theme = useTheme();
  // The navigation theme sets the native header's appearance: without `dark`, iOS draws the bar's glass and
  // fallback text in light mode, even in dark.
  const navigationTheme = useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme;
    return {
      ...base,
      colors: {
        ...base.colors,
        primary: theme.ink,
        background: theme.bg,
        card: theme.bg,
        text: theme.ink,
        border: theme.line,
        notification: theme.danger,
      },
    };
  }, [dark, theme]);
  // iOS fills a sheet with its own material and rounds it; Android's sheet paints nothing, so it takes the raised
  // surface and Material's 28 dp corners.
  const sheetContent = {
    backgroundColor: Platform.OS === "android" ? theme.raised : "transparent",
  };
  const sheetCorner = Platform.OS === "android" ? 28 : undefined;
  useEffect(() => {
    openTestRoute?.(router);
  }, [router]);

  const utility = {
    headerShadowVisible: false,
    headerLargeTitleShadowVisible: false,
    ...(Platform.OS === "ios"
      ? { headerLargeTitle: true, headerTransparent: true, headerTintColor: theme.ink }
      : { header: AndroidHeader }),
  };
  const app = (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ThemeProvider value={navigationTheme}>
        <StatusBar style="auto" />
        <Stack screenOptions={{ headerBackButtonDisplayMode: "minimal" }}>
          <Stack.Screen name="index" options={{ headerShown: false, title: canvasWords.canvas }} />
          <Stack.Screen name="room" options={{ title: canvasWords.room }} />
          <Stack.Screen name="chats" options={{ headerShown: false }} />
          <Stack.Screen name="notices" options={utility} />
          <Stack.Screen name="needs-you" options={utility} />
          <Stack.Screen name="home" options={utility} />
          <Stack.Screen name="sharing" options={utility} />
          <Stack.Screen name="received" options={utility} />
          <Stack.Screen name="received-lists" options={{ ...utility, title: sharingWords.lists }} />
          <Stack.Screen
            name="received-room"
            options={{
              title: canvasWords.room,
              header: Platform.OS === "android" ? AndroidHeader : undefined,
              headerTransparent: false,
              headerLargeTitle: false,
              headerStyle: { backgroundColor: theme.bg },
              headerTintColor: theme.ink,
              scrollEdgeEffects: { top: "hidden", bottom: "hidden" },
            }}
          />
          <Stack.Screen name="checks" options={{ title: "dohc checks" }} />
          <Stack.Screen name="chat/[id]" />
          {/* An agent's card: a sheet that fits its lines and closes by swiping down or tapping outside it. */}
          <Stack.Screen
            name="agent-card"
            options={{
              presentation: "formSheet",
              sheetAllowedDetents: "fitToContents",
              sheetGrabberVisible: true,
              sheetCornerRadius: sheetCorner,
              headerShown: false,
              contentStyle: sheetContent,
            }}
          />
          <Stack.Screen
            name="settings"
            options={{
              title: accountWords.settings,
              headerShadowVisible: false,
              ...(Platform.OS === "ios"
                ? {
                    headerLargeTitle: true,
                    headerTransparent: true,
                    headerLargeTitleShadowVisible: false,
                    headerTintColor: theme.ink,
                  }
                : {}),
            }}
          />
          <Stack.Screen
            name="settings-notifications"
            options={{ title: accountWords.alerts, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="settings-sessions"
            options={{ title: accountWords.signedInDevices, headerShadowVisible: false }}
          />
          <Stack.Screen
            name="settings-agents"
            options={{ title: accountWords.agents, headerShadowVisible: false }}
          />
          <Stack.Screen name="search" options={{ title: workspaceWords.search }} />
          <Stack.Screen
            name="deleted-files"
            options={{ ...utility, title: confirmWords.recentlyDeleted }}
          />
          <Stack.Screen
            name="page-versions"
            options={{ ...utility, title: appWords.earlierVersions }}
          />
          <Stack.Screen name="page-version" options={{ title: "", headerShadowVisible: false }} />
          <Stack.Screen name="outbox" options={{ title: chatWords.messagesOnPhone }} />
          <Stack.Screen name="app-review" options={{ title: appWords.review }} />
          {/* A record's field, changed in a sheet with Cancel and Save in its header. */}
          <Stack.Screen name="collection-field" options={{ presentation: "modal" }} />
          {/* What the app icon's shortcut opens, in a sheet with Cancel and Add in its own bar. */}
          <Stack.Screen
            name="capture"
            options={() => ({
              presentation: "modal",
              headerShown: false,
              // As the first thing on screen it has nothing to slide over. It still slides away.
              animation: launchesCapture() ? "none" : "default",
            })}
            listeners={({ navigation }) => ({
              transitionEnd: () => {
                if (!launchesCapture()) return;
                captureShown();
                navigation.setOptions({ animation: "default" });
              },
            })}
          />
          {/* The app runs under its own name, without the swipe back that the app's own swipes would meet. */}
          <Stack.Screen name="app-run" options={{ gestureEnabled: false }} />
          <Stack.Screen name="sketch" options={{ gestureEnabled: false }} />
          <Stack.Screen name="file" />
          <Stack.Screen
            name="file-changes"
            options={{
              title: changeWords.title,
              headerShadowVisible: false,
              ...(Platform.OS === "android" ? { header: AndroidHeader } : {}),
            }}
          />
          <Stack.Screen
            name="workspaces"
            options={{
              presentation: "formSheet",
              sheetAllowedDetents: "fitToContents",
              sheetGrabberVisible: true,
              sheetCornerRadius: sheetCorner,
              headerShown: false,
              contentStyle: sheetContent,
            }}
          />
        </Stack>
        <PageEditors />
      </ThemeProvider>
    </GestureHandlerRootView>
  );
  // Any build without sample data signs in to a server first. Android's menu sheet sits outside the gate, so Connect's
  // menus have it too.
  return (
    <KeyboardProvider>
      {SampleAccount ? (
        <SampleAccount>
          <ToastHost>
            <WorkspacesProvider>
              <CanvasSession>
                <PortalProvider>{app}</PortalProvider>
              </CanvasSession>
            </WorkspacesProvider>
          </ToastHost>
        </SampleAccount>
      ) : (
        <AccountProvider>
          <AccountGate>
            <ToastHost>
              <WorkspacesProvider>
                <UploadProvider>
                  <CanvasSession>
                    <PortalProvider>{app}</PortalProvider>
                  </CanvasSession>
                </UploadProvider>
                <FeedNotice />
              </WorkspacesProvider>
              <AlertTaps />
            </ToastHost>
          </AccountGate>
        </AccountProvider>
      )}
      {Platform.OS === "android" ? <ChoiceSheetHost /> : null}
    </KeyboardProvider>
  );
}
