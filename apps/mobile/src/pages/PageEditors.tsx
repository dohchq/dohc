import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentRef,
} from "react";
import { AppState, StyleSheet, View } from "react-native";
import { Portal } from "react-native-teleport";
import { WebView } from "react-native-webview";
import { PageScrollTop } from "../../modules/page-scroll-top";
import { useAccountStores } from "../account/AccountProvider";
import { sketchFolderUri, sketchHtmlUri } from "../sketches/sketchFile";
import { afterLaunch } from "../startup";
import { useTheme } from "../theme";
import { editorFolderUri, editorHtmlUri } from "./editorFile";
import { editorHost, editorPool, sketchPool, type Editor, type EditorPool } from "./editorPool";

// A page's text can show before its screen finishes sliding in. The next spare loads after that.
const SETTLED_MS = 600;

interface Kind {
  readonly pool: EditorPool;
  readonly htmlUri: () => Promise<string>;
  /** Read access to the editor's folder only: the web view never reads the rest of the app's files. */
  readonly folderUri: string;
  readonly web?: Partial<ComponentProps<typeof WebView>>;
}

const pages: Kind = {
  pool: editorPool,
  htmlUri: editorHtmlUri,
  folderUri: editorFolderUri,
  web: {
    keyboardDisplayRequiresUserAction: false,
    // WebKit's own bar above the keyboard repeats Done; the header's system Done is the one way out.
    hideKeyboardAccessoryView: true,
    removeIosKeyboardObserver: true,
  },
};
// Each reads sketchFile.ts when first used: loading it looks up every sketch asset, which launch doesn't wait for.
const sketches: Kind = {
  pool: sketchPool,
  htmlUri: () => sketchHtmlUri(),
  get folderUri() {
    return sketchFolderUri;
  },
};

/** Every page's and sketch's web view, and the spares. They belong to this hidden view for React, and each shows on the
 * screen that took it: the portal moves the native view there without loading it again. */
export function PageEditors() {
  const { editors, wanted, inUse } = useSyncExternalStore(editorPool.subscribe, editorPool.state);
  // Pages come first: a sketch's spare waits for the page's spare to load, and makes room for an open page.
  const held = inUse || wanted || editors.some((editor) => !editor.started);
  useEffect(() => {
    if (inUse) sketchPool.discard();
  }, [inUse]);
  return (
    <>
      <Editors kind={pages} />
      <Editors kind={sketches} held={held} />
    </>
  );
}

function Editors({ kind, held = false }: { kind: Kind; held?: boolean }) {
  const { pool, htmlUri } = kind;
  const state = useSyncExternalStore(pool.subscribe, pool.state);
  const { editors } = state;
  const wanted = state.wanted && !held;
  const { signIn } = useAccountStores();
  useEffect(() => () => pool.discard(), [pool, signIn]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") pool.resume();
    });
    return () => subscription.remove();
  }, [pool]);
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
      void htmlUri().then(
        (uri) => {
          if (alive) pool.prepare(uri);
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
        pool === sketchPool || pool.state().editors.length > 0 ? SETTLED_MS : 0,
      );
    });
    const subscription = AppState.addEventListener("change", prepare);
    return () => {
      alive = false;
      clearTimeout(timer);
      cancel();
      subscription.remove();
    };
  }, [htmlUri, pool, wanted]);
  // As large as the window, so a page given to the spare lays out at its real width before it moves.
  return (
    <View
      style={styles.hidden}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {editors.map((editor) => (
        <EditorView key={editor.id} editor={editor} kind={kind} />
      ))}
    </View>
  );
}

function EditorView({ editor, kind }: { editor: Editor; kind: Kind }) {
  const { id, uri, started } = editor;
  const { pool } = kind;
  const theme = useTheme();
  const web = useRef<ComponentRef<typeof WebView>>(null);
  useLayoutEffect(
    () => pool.attach(id, (script) => web.current?.injectJavaScript(script)),
    [id, pool],
  );
  const lost = () => pool.lost(id);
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
          allowingReadAccessToURL={kind.folderUri}
          allowFileAccess
          onMessage={(event) => pool.message(id, event.nativeEvent.data)}
          onError={lost}
          onContentProcessDidTerminate={lost}
          onRenderProcessGone={lost}
          scrollEnabled={false}
          // The page scales its text by the system's size (`textScale`); Android's web view would scale it again.
          textZoom={100}
          style={[styles.fill, { backgroundColor: theme.bg }]}
          {...kind.web}
        />
      </Portal>
    </PageScrollTop>
  );
}

const styles = StyleSheet.create({
  hidden: { position: "absolute", inset: 0, opacity: 0 },
  fill: { flex: 1 },
});
