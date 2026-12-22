import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ComponentRef } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { Portal } from "react-native-teleport";
import { WebView } from "react-native-webview";
import { PageScrollTop } from "../../modules/page-scroll-top";
import { useAccountStores } from "../account/AccountProvider";
import { afterLaunch } from "../startup";
import { useTheme } from "../theme";
import { editorFolderUri, editorHtmlUri } from "./editorFile";
import { editorHost, editorPool, type Editor } from "./editorPool";

// A page's text can show before its screen finishes sliding in. The next spare loads after that.
const SETTLED_MS = 600;

/** Every page's web view, and the spare. They belong to this hidden view for React, and each shows on the page that
 * took it: the portal moves the native view there without loading it again. */
export function PageEditors() {
  const { editors, wanted } = useSyncExternalStore(editorPool.subscribe, editorPool.state);
  const { signIn } = useAccountStores();
  useEffect(() => () => editorPool.discard(), [signIn]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") editorPool.resume();
    });
    return () => subscription.remove();
  }, []);
  // The first spare starts after the first canvas render, so launch doesn't load it alongside the first screen. One is
  // made only in front, so a phone short of memory in the background isn't asked again and again.
  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    let ready = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const prepare = () => {
      if (!ready || AppState.currentState !== "active") return;
      // Asking for the files again puts back any the system cleared. If that fails, as on a full disk, the next return
      // to the front tries again.
      void editorHtmlUri().then(
        (uri) => {
          if (alive) editorPool.prepare(uri);
        },
        () => undefined,
      );
    };
    const cancel = afterLaunch("canvas", () => {
      timer = setTimeout(
        () => {
          ready = true;
          prepare();
        },
        editorPool.state().editors.length > 0 ? SETTLED_MS : 0,
      );
    });
    const subscription = AppState.addEventListener("change", prepare);
    return () => {
      alive = false;
      clearTimeout(timer);
      cancel();
      subscription.remove();
    };
  }, [wanted]);
  // As large as the window, so a page given to the spare lays out at its real width before it moves.
  return (
    <View
      style={styles.hidden}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {editors.map((editor) => (
        <EditorView key={editor.id} editor={editor} />
      ))}
    </View>
  );
}

function EditorView({ editor }: { editor: Editor }) {
  const { id, uri, started } = editor;
  const theme = useTheme();
  const web = useRef<ComponentRef<typeof WebView>>(null);
  useLayoutEffect(
    () => editorPool.attach(id, (script) => web.current?.injectJavaScript(script)),
    [id],
  );
  const gone = () => editorPool.lost(id, "process");
  return (
    // Inactive: while hidden, the web view never takes a status-bar tap from the screen in front.
    <PageScrollTop active={false} ready={started} style={StyleSheet.absoluteFill}>
      {/* Pinned to every edge: until a page takes it, the portal is positioned absolutely and `flex` gives it no size,
          so a page given to the spare would first lay out at no width and open away from its heading. */}
      <Portal hostName={editorHost(id)} style={StyleSheet.absoluteFill}>
        <WebView
          ref={web}
          // Every URL goes through onShouldStartLoadWithRequest; a narrow originWhitelist would hand one to
          // Linking.openURL first. The page never navigates away from its HTML file; links go through openLink.
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={(request) => request.url === uri}
          source={{ uri }}
          // Read access to the editor's folder only: the page never reads the rest of the app's files.
          allowingReadAccessToURL={editorFolderUri}
          allowFileAccess
          onMessage={(event) => editorPool.message(id, event.nativeEvent.data)}
          onError={() => editorPool.lost(id, "load")}
          onContentProcessDidTerminate={gone}
          onRenderProcessGone={gone}
          keyboardDisplayRequiresUserAction={false}
          // WebKit's own bar above the keyboard repeats Done; the header's system Done is the one way out.
          hideKeyboardAccessoryView
          removeIosKeyboardObserver
          scrollEnabled={false}
          // The page scales its text by the system's size (`textScale`); Android's web view would scale it again.
          textZoom={100}
          style={[styles.fill, { backgroundColor: theme.bg }]}
        />
      </Portal>
    </PageScrollTop>
  );
}

const styles = StyleSheet.create({
  hidden: { position: "absolute", inset: 0, opacity: 0 },
  fill: { flex: 1 },
});
