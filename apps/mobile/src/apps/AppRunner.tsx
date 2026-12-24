import { Stack, useIsFocused, useRouter } from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { AppWebView } from "../../modules/app-web-view";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { useTheme } from "../theme";
import { HoldScreen } from "../workspace/ListStates";
import { createNavigationRule, externalLink } from "./appNavigation";
import type { RunningApp } from "./appStore";
import { offerLink } from "./offerLink";
import { useAppRequests } from "./openFromApp";

// The running app, full screen in its own web view. The screen opens as its launch starts, and shows loading until it
// runs. Native Back closes it, and the screen leaves whenever the runner ends the app or its launch. When its web
// process dies, the runner stops it, and its review says so (AppReview.tsx). While it runs, the workspace's apps are
// read again every CHECK_MS and on each return to the foreground, so a revoke on another phone or a withdrawn
// publication closes it within that time; the server has already ended the app's access.
//
// On Android the app runs in AppWebView (modules/app-web-view), which decides its loads in native code. On iOS the
// WebView's settings are pinned for the app sandbox:
// - `originWhitelist` lets every address reach the navigation rule, so react-native-webview never hands one to the
//   system itself;
// - no window opens. A tapped link opens in Safari only when externalLink allows it and the person says so, since
//   WebKit alone decides whether a tap was needed;
// - nothing is decided from a load event or `navigationType`, which the app can fire.
const CHECK_MS = 15_000;
const ANY_ORIGIN = ["*"];
const ignore = () => undefined;
/** An arriving app gives a little, then comes home. */
const GIVE = { scale: 0.97, duration: 110 } as const;
const LAND = { duration: 320, dampingRatio: 0.62 } as const;

export function AppRunScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { runner, apps } = useAccountStores();
  const { origin } = useSignIn();
  const running = useSyncExternalStore(runner.subscribe, runner.state);
  const launching = useSyncExternalStore(runner.subscribe, runner.launching);
  // A launch the app asked for while it ran ends with the screen.
  const [leaving] = useState(() => new AbortController());
  useEffect(() => () => leaving.abort(), [leaving]);
  // Only while it's on top: a Collection the app opened above it stays until Back brings the person here.
  const focused = useIsFocused();
  useEffect(() => {
    if (focused && !running && !launching && router.canGoBack()) router.back();
  }, [focused, running, launching, router]);
  // Leaving the screen, by Back or otherwise, ends the app, but keeps a stopped app for its review to show.
  useEffect(
    () => () => {
      const kept = runner.stopped();
      runner.end((scope) => scope !== kept);
    },
    [runner],
  );
  useEffect(() => {
    if (!apps) return;
    const timer = setInterval(() => void apps.check(), CHECK_MS);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void apps.check();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [apps]);
  const title = running?.name ?? launching?.name ?? "";
  const options = useMemo(
    () => ({
      title,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
    }),
    [title, theme],
  );
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <Stack.Screen options={options} />
      {running ? (
        <Arrival key={running.key} approved={running.approved}>
          {(onShown) =>
            AppWebView ? (
              <AndroidAppView
                app={running}
                serverOrigin={origin}
                leaving={leaving.signal}
                onShown={onShown}
                onEnd={() => runner.stop()}
              />
            ) : (
              <AppView
                app={running}
                serverOrigin={origin}
                leaving={leaving.signal}
                onShown={onShown}
                onStopped={() => runner.stop()}
              />
            )
          }
        </Arrival>
      ) : launching ? (
        <HoldScreen />
      ) : null}
    </View>
  );
}

/**
 * An app the person just approved lands with one rich beat as its page says it's on screen, and never again. It is in
 * sight from the start, so an app whose server is too old to say so is only without the moment.
 */
function Arrival({
  approved,
  children,
}: {
  approved: boolean;
  children(onShown: () => void): ReactNode;
}) {
  const arrived = useRef(!approved);
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const land = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const onShown = useCallback(() => {
    if (arrived.current) return;
    // Out of sight, it arrives without the moment, which doesn't wait for the person to return.
    arrived.current = true;
    if (AppState.currentState !== "active") return;
    haptics.finished();
    if (!reduced)
      scale.value = withSequence(
        withTiming(GIVE.scale, { duration: GIVE.duration }),
        withSpring(1, LAND),
      );
  }, [reduced, scale]);
  return <Animated.View style={[{ flex: 1 }, approved && land]}>{children(onShown)}</Animated.View>;
}

function AppView({
  app,
  serverOrigin,
  leaving,
  onShown,
  onStopped,
}: {
  app: RunningApp;
  serverOrigin: string;
  leaving: AbortSignal;
  onShown(): void;
  onStopped(): void;
}) {
  const theme = useTheme();
  const [allows] = useState(() => createNavigationRule(app.action));
  const ask = useAppRequests(app, leaving, onShown);
  return (
    <WebView
      style={{ flex: 1, backgroundColor: theme.bg }}
      source={{
        uri: app.action,
        method: "POST",
        body: `handoff=${encodeURIComponent(app.handoff)}`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }}
      incognito
      cacheEnabled={false}
      sharedCookiesEnabled={false}
      javaScriptCanOpenWindowsAutomatically={false}
      originWhitelist={ANY_ORIGIN}
      onShouldStartLoadWithRequest={(request) => {
        void ask(request);
        return allows(request);
      }}
      onOpenWindow={(event) => {
        const url = externalLink(event.nativeEvent.targetUrl, app.action, serverOrigin);
        if (url) offerLink(url);
      }}
      onFileDownload={ignore}
      onContentProcessDidTerminate={onStopped}
      mediaCapturePermissionGrantType="deny"
      allowsLinkPreview={false}
      allowsPictureInPictureMediaPlayback={false}
    />
  );
}

function AndroidAppView({
  app,
  serverOrigin,
  leaving,
  onShown,
  onEnd,
}: {
  app: RunningApp;
  serverOrigin: string;
  leaving: AbortSignal;
  onShown(): void;
  onEnd(): void;
}) {
  // Android draws under the keyboard and the system bar, so the app's view ends above both, and scrolls its focused
  // field into sight.
  const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  const { bottom } = useSafeAreaInsets();
  const ask = useAppRequests(app, leaving, onShown);
  if (!AppWebView) return null;
  return (
    <AppWebView
      style={{ flex: 1, marginBottom: Math.max(keyboard, bottom) }}
      bootstrap={app.action}
      handoff={app.handoff}
      onOpenLink={(event) => {
        const url = externalLink(event.nativeEvent.url, app.action, serverOrigin);
        if (url) offerLink(url);
      }}
      onAsk={(event) => void ask({ url: event.nativeEvent.url, isTopFrame: true })}
      onEnd={onEnd}
    />
  );
}
